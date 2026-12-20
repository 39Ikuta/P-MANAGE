//! Windows only enumerates candidates. The caller must obtain explicit session
//! consent for a Public profile and recheck the entire selection during use.
use sha2::{Digest, Sha256};
use std::{collections::HashMap, net::Ipv4Addr};
use windows::{
    Networking::Connectivity::{NetworkConnectivityLevel, NetworkInformation},
    Win32::{
        Foundation::RPC_E_CHANGED_MODE,
        NetworkManagement::{IpHelper::*, Ndis::IfOperStatusUp},
        Networking::{
            NetworkListManager::*,
            WinSock::{AF_INET, IpDadStatePreferred},
        },
        System::Com::*,
    },
    core::{GUID, Result as WinResult},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Network {
    pub addr: Ipv4Addr,
    pub mask: Ipv4Addr,
    pub public: bool,
    adapter: GUID,
    profile: GUID,
    wifi: bool,
    ssid: Option<WifiName>,
}

// The name comes from a nearby device. Never interpret it as markup or a trust signal.
#[derive(Clone, Copy, Eq, PartialEq)]
struct WifiName([u8; 32]);

impl std::fmt::Debug for WifiName {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<Wi-Fi name>")
    }
}

impl WifiName {
    fn parse(name: &str) -> Option<Self> {
        if name.trim().is_empty() || name.len() > 32 || name.chars().any(|c| {
            c.is_control() || matches!(c as u32, 0x061c | 0x200b..=0x200f | 0x2028..=0x202e | 0x2060..=0x206f | 0xfeff | 0xfffd)
        }) {
            return None;
        }
        let mut bytes = [0; 32];
        bytes[..name.len()].copy_from_slice(name.as_bytes());
        Some(Self(bytes))
    }
}

// Query only the connected profile for the selected physical adapter. No scan,
// WLAN credentials, BSSID, geolocation or fallback to a saved profile name.
fn connected_name(adapter: GUID) -> Option<WifiName> {
    let profiles = NetworkInformation::GetConnectionProfiles().ok()?;
    let mut found = None;
    for index in 0..profiles.Size().ok()? {
        let profile = profiles.GetAt(index).ok()?;
        if profile.IsWlanConnectionProfile().ok() != Some(true)
            || profile.NetworkAdapter().and_then(|a| a.NetworkAdapterId()).ok() != Some(adapter)
            || profile.GetNetworkConnectivityLevel().ok()? == NetworkConnectivityLevel::None
        {
            continue;
        }
        if found.is_some() {
            return None;
        }
        let raw = profile.WlanConnectionProfileDetails().ok()?.GetConnectedSsid().ok()?;
        found = Some(WifiName::parse(&String::from_utf16(&raw).ok()?)?);
    }
    found
}

impl Network {
    /// A selection identifier, never a credential. Keep Windows GUIDs out of the webview.
    pub fn token(&self) -> String {
        Sha256::new()
            .chain_update(b"p-manage/together/network/v1")
            .chain_update(self.adapter.to_u128().to_be_bytes())
            .chain_update(self.profile.to_u128().to_be_bytes())
            .chain_update(self.addr.octets())
            .chain_update(self.mask.octets())
            .chain_update([self.public as u8, self.wifi as u8])
            .chain_update(self.ssid.map_or([0; 32], |name| name.0))
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    pub fn ssid(&self) -> Option<&str> {
        let name = self.ssid.as_ref()?;
        std::str::from_utf8(&name.0).ok().map(|s| s.trim_end_matches(char::from(0)))
    }

    pub fn label(&self) -> String {
        if self.wifi { "Wi-Fi" } else { "Ethernet" }.into()
    }

    #[cfg(any(test, feature = "loopback-qa"))]
    pub fn loopback() -> Self {
        Self {
            addr: Ipv4Addr::LOCALHOST,
            mask: Ipv4Addr::new(255, 0, 0, 0),
            public: false,
            adapter: GUID::zeroed(),
            profile: GUID::zeroed(),
            wifi: false,
            ssid: None,
        }
    }
}

struct Apartment(bool);
impl Drop for Apartment {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: Balance a successful CoInitializeEx on this same thread.
            unsafe { CoUninitialize() };
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Profile {
    id: GUID,
    public: bool,
}

// None is sticky. Never choose a profile by enumeration order on an ambiguous adapter.
type Profiles = HashMap<GUID, Option<Profile>>;

fn record(
    profiles: &mut Profiles,
    adapter: GUID,
    id: GUID,
    domain: NLM_DOMAIN_TYPE,
    category: NLM_NETWORK_CATEGORY,
) {
    let eligible = adapter != GUID::zeroed()
        && id != GUID::zeroed()
        && domain == NLM_DOMAIN_TYPE_NON_DOMAIN_NETWORK
        && matches!(
            category,
            NLM_NETWORK_CATEGORY_PRIVATE | NLM_NETWORK_CATEGORY_PUBLIC
        );
    let next = eligible.then_some(Profile {
        id,
        public: category == NLM_NETWORK_CATEGORY_PUBLIC,
    });
    profiles
        .entry(adapter)
        .and_modify(|old| {
            if *old != next {
                *old = None;
            }
        })
        .or_insert(next);
}

fn profiles() -> WinResult<Profiles> {
    // SAFETY: The interfaces never leave the apartment and drop before its guard.
    unsafe {
        let init = CoInitializeEx(None, COINIT_MULTITHREADED);
        if init != RPC_E_CHANGED_MODE {
            init.ok()?;
        }
        let _apartment = Apartment(init.is_ok());
        let manager: INetworkListManager = CoCreateInstance(&NetworkListManager, None, CLSCTX_ALL)?;
        let connections = manager.GetNetworkConnections()?;
        let mut result = Profiles::new();
        loop {
            let mut items = [None];
            let mut fetched = 0;
            connections.Next(&mut items, Some(&mut fetched))?;
            let [Some(connection)] = items else { break };
            if !connection.IsConnected()?.as_bool() {
                continue;
            }
            let network = connection.GetNetwork()?;
            record(
                &mut result,
                connection.GetAdapterId()?,
                network.GetNetworkId()?,
                network.GetDomainType()?,
                network.GetCategory()?,
            );
        }
        Ok(result)
    }
}

pub fn networks() -> Result<Vec<Network>, String> {
    let read = || profiles().map_err(|_| "Cannot read Windows network profiles.");
    let before = read()?;
    if before.is_empty() {
        return Ok(Vec::new());
    }
    let mut result = Vec::new();
    // SAFETY: IP Helper allocates a variable-length IPv4 table. Inspect it synchronously
    // for precisely NumEntries rows and free the table after copying the addresses.
    unsafe {
        let mut table = std::ptr::null_mut();
        GetUnicastIpAddressTable(AF_INET, &mut table)
            .ok()
            .map_err(|_| "Cannot read adapter addresses.")?;
        let rows = std::slice::from_raw_parts(
            std::ptr::addr_of!((*table).Table).cast::<MIB_UNICASTIPADDRESS_ROW>(),
            (*table).NumEntries as usize,
        );
        for row in rows {
            let prefix = row.OnLinkPrefixLength;
            if row.DadState != IpDadStatePreferred
                || !(1..=30).contains(&prefix)
                || row.SkipAsSource
            {
                continue;
            }
            let ip = Ipv4Addr::from(row.Address.Ipv4.sin_addr.S_un.S_addr.to_ne_bytes());
            // The socket binds by address. A duplicate across two interfaces is ambiguous.
            if !ip.is_private()
                || rows.iter().any(|r| {
                    r.InterfaceIndex != row.InterfaceIndex
                        && r.Address.Ipv4.sin_addr.S_un.S_addr
                            == row.Address.Ipv4.sin_addr.S_un.S_addr
                })
            {
                continue;
            }
            let mut nic = MIB_IF_ROW2 {
                InterfaceLuid: row.InterfaceLuid,
                ..Default::default()
            };
            // The low bit is HardwareInterface in MIB_IF_ROW2.
            if GetIfEntry2(&mut nic).is_err()
                || nic.OperStatus != IfOperStatusUp
                || !matches!(nic.Type, IF_TYPE_ETHERNET_CSMACD | IF_TYPE_IEEE80211)
                || nic.InterfaceAndOperStatusFlags._bitfield & 1 == 0
            {
                continue;
            }
            let Some(Some(profile)) = before.get(&nic.InterfaceGuid) else {
                continue;
            };
            result.push(Network {
                addr: ip,
                mask: Ipv4Addr::from(u32::MAX << (32 - prefix)),
                public: profile.public,
                adapter: nic.InterfaceGuid,
                profile: profile.id,
                wifi: nic.Type == IF_TYPE_IEEE80211,
                ssid: None,
            });
        }
        FreeMibTable(table.cast());
    }
    for net in result.iter_mut().filter(|net| net.wifi) {
        net.ssid = connected_name(net.adapter);
    }
    // Avoid combining a profile from one network with an address acquired on another.
    let after = read()?;
    result.retain(|net| before.get(&net.adapter) == after.get(&net.adapter));
    Ok(result)
}

/// Ask Winsock which local address it would use. The caller still needs to
/// validate the destination and match this address to one eligible adapter.
pub fn route_source(peer: Ipv4Addr) -> Option<Ipv4Addr> {
    use std::net::{SocketAddr, UdpSocket};

    if peer.is_unspecified() || peer.is_multicast() || peer.is_broadcast() {
        return None;
    }
    // UDP connect selects a route without sending a datagram. A numeric endpoint
    // avoids DNS, and the socket is dropped without a send or a receive.
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((peer, 1)).ok()?;
    let SocketAddr::V4(local) = socket.local_addr().ok()? else {
        return None;
    };
    let source = *local.ip();
    (!source.is_unspecified() && !source.is_multicast() && !source.is_broadcast()).then_some(source)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_lookup_resolves_loopback_without_a_listener() {
        assert_eq!(route_source(Ipv4Addr::LOCALHOST), Some(Ipv4Addr::LOCALHOST));
    }

    #[test]
    fn route_lookup_rejects_non_unicast_destinations() {
        for peer in [
            Ipv4Addr::UNSPECIFIED,
            Ipv4Addr::BROADCAST,
            Ipv4Addr::new(224, 0, 0, 251),
        ] {
            assert_eq!(route_source(peer), None);
        }
    }

    #[test]
    fn wifi_names_reject_disguised_or_invalid_labels() {
        for name in ["", "  ", "A\0B", "Public\nPrivate", "Team\u{202e}abc", "\u{2066}A", &"a".repeat(33)] {
            assert!(WifiName::parse(name).is_none());
        }
        assert!(WifiName::parse("Office 🌿").is_some());
        assert!(WifiName::parse(&"b".repeat(32)).is_some());
        assert_eq!(Network::loopback().ssid(), None);
    }

    #[test]
    fn windows_profile_filter() {
        for net in networks().expect("Windows adapter enumeration") {
            assert!(net.addr.is_private());
            assert!((1..=30).contains(&u32::from(net.mask).count_ones()));
            assert_ne!(net.profile, GUID::zeroed());
            assert_ne!(net.adapter, GUID::zeroed());
        }
    }

    #[test]
    fn session_scope_changes_with_network_profile_or_adapter() {
        let base = Network {
            addr: Ipv4Addr::new(192, 168, 1, 19),
            mask: Ipv4Addr::new(255, 255, 255, 0),
            adapter: GUID::from_u128(1),
            profile: GUID::from_u128(2),
            wifi: true,
            ssid: WifiName::parse("Team Wi-Fi"),
            public: false,
        };
        assert_eq!(base.token().len(), 64);
        assert_eq!(base.token(), base.clone().token());
        assert_eq!(base.label(), "Wi-Fi");
        assert_eq!(base.ssid(), Some("Team Wi-Fi"));
        assert!(!format!("{base:?}").contains("Team Wi-Fi"));
        for other in [
            Network { ssid: WifiName::parse("Other"), ..base },
            Network { ssid: None, ..base },
            Network {
                public: true,
                ..base
            },
            Network {
                wifi: false,
                ..base
            },
            Network {
                addr: Ipv4Addr::new(192, 168, 1, 20),
                ..base
            },
            Network {
                mask: Ipv4Addr::new(255, 255, 0, 0),
                ..base
            },
            Network {
                adapter: GUID::from_u128(3),
                ..base
            },
            Network {
                profile: GUID::from_u128(4),
                ..base
            },
        ] {
            assert_ne!(base, other);
            assert_ne!(base.token(), other.token());
        }
    }

    #[test]
    fn only_unique_non_domain_profiles_qualify() {
        let mut map = Profiles::new();
        let adapter = GUID::from_u128(1);
        let id = GUID::from_u128(2);
        let local = NLM_DOMAIN_TYPE_NON_DOMAIN_NETWORK;
        record(&mut map, adapter, id, local, NLM_NETWORK_CATEGORY_PRIVATE);
        assert_eq!(map[&adapter], Some(Profile { id, public: false }));
        record(&mut map, adapter, id, local, NLM_NETWORK_CATEGORY_PUBLIC);
        assert_eq!(map[&adapter], None);
        map.clear();
        record(&mut map, adapter, id, local, NLM_NETWORK_CATEGORY_PUBLIC);
        assert_eq!(map[&adapter], Some(Profile { id, public: true }));
        record(
            &mut map,
            adapter,
            GUID::from_u128(3),
            local,
            NLM_NETWORK_CATEGORY_PUBLIC,
        );
        record(&mut map, adapter, id, local, NLM_NETWORK_CATEGORY_PUBLIC);
        assert_eq!(map[&adapter], None);
        for (profile, domain, category) in [
            (
                id,
                NLM_DOMAIN_TYPE_DOMAIN_NETWORK,
                NLM_NETWORK_CATEGORY_PRIVATE,
            ),
            (id, local, NLM_NETWORK_CATEGORY_DOMAIN_AUTHENTICATED),
            (GUID::zeroed(), local, NLM_NETWORK_CATEGORY_PUBLIC),
        ] {
            map.clear();
            record(&mut map, adapter, profile, domain, category);
            assert_eq!(map[&adapter], None);
        }
    }
}
