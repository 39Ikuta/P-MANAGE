//! Discovery invites are local. Only a privately delivered invite may cross subnets.
use super::*;
use std::net::SocketAddrV4;

const NO_ROUTE: &str = "Windows could not find an eligible Wi-Fi or Ethernet connection to the host. Check the network route or VPN.";
const WRONG_ROUTE: &str =
    "The connection to the host changed. Paste the invite again and confirm the selected network.";
const LOCAL_ONLY: &str = "This nearby invite works only on the host’s subnet. Update both PCs and ask the host to use Copy invite.";

pub(super) struct Invite {
    pub addr: SocketAddrV4,
    pub pin: String,
    pub proof: Option<Zeroizing<String>>,
}

fn private_peer(ip: Ipv4Addr) -> bool {
    ip.is_private() || (cfg!(any(test, feature = "loopback-qa")) && ip.is_loopback())
}

pub(super) fn parse_invite(s: &str) -> Result<Invite> {
    fn hex(value: &str) -> Result<String> {
        if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(INVALID.into());
        }
        Ok(value.to_ascii_lowercase())
    }
    if s.len() > 512 {
        return Err(INVALID.into());
    }
    let mut parts = s.trim().split('|');
    let version = parts.next();
    let addr: SocketAddrV4 = parts.next().ok_or(INVALID)?.parse().map_err(|_| INVALID)?;
    let pin = hex(parts.next().ok_or(INVALID)?)?;
    let proof = match version {
        Some("pmt2") => None,
        Some("pmt3") => Some(Zeroizing::new(hex(parts.next().ok_or(INVALID)?)?)),
        _ => return Err(INVALID.into()),
    };
    if parts.next().is_some() || addr.port() == 0 || !private_peer(*addr.ip()) {
        return Err(INVALID.into());
    }
    Ok(Invite { addr, pin, proof })
}

fn source(peer: Ipv4Addr) -> Option<Ipv4Addr> {
    #[cfg(any(test, feature = "loopback-qa"))]
    if peer.is_loopback() {
        // Two QA processes can bind different loopback addresses with simulated /25 masks.
        return networks().ok()?.first().map(|net| net.addr);
    }
    wire::route_source(peer)
}

pub(super) fn route_matches(net: Network, peer: Ipv4Addr) -> bool {
    private_peer(peer) && source(peer) == Some(net.addr)
}

// Some(false) is a usable local peer. Some(true) requires private admission.
pub(super) fn routed(net: Network, peer: Ipv4Addr) -> Option<bool> {
    if !private_peer(peer) || net.mask.is_unspecified() || (net.addr == peer && !peer.is_loopback())
    {
        return None;
    }
    if net.addr & net.mask == peer & net.mask {
        return on_link((net.addr, net.mask), peer).then_some(false);
    }
    Some(true)
}

impl Invite {
    pub fn select(&self, nets: &[Network]) -> Result<(Network, bool)> {
        let peer = *self.addr.ip();
        self.select_source(nets, source(peer).ok_or(NO_ROUTE)?)
    }

    fn select_source(&self, nets: &[Network], local: Ipv4Addr) -> Result<(Network, bool)> {
        let mut matches = nets.iter().filter(|net| net.addr == local);
        let net = *matches.next().ok_or(NO_ROUTE)?;
        if matches.next().is_some() {
            return Err(NO_ROUTE.into());
        }
        let remote = routed(net, *self.addr.ip()).ok_or(INVALID)?;
        if remote && self.proof.is_none() {
            return Err(LOCAL_ONLY.into());
        }
        Ok((net, remote))
    }

    pub fn confirmed(&self, req: &Value, nets: Vec<Network>) -> Result<Network> {
        let (net, remote) = self.select(&nets)?;
        if remote && req["network"].as_str().is_none() {
            return Err(WRONG_ROUTE.into());
        }
        if !selected_networks(req, nets)?.contains(&net) {
            return Err(WRONG_ROUTE.into());
        }
        Ok(net)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routed_invite_requires_exact_adapter_and_consent() {
        let mut wifi = Network::loopback();
        wifi.addr = Ipv4Addr::new(10, 20, 5, 85);
        wifi.mask = Ipv4Addr::new(255, 255, 255, 128);
        wifi.public = true;
        let mut lan = wifi;
        lan.addr = Ipv4Addr::new(192, 168, 0, 7);
        lan.public = false;
        let nets = [lan, wifi];
        let pin = random().unwrap();
        let proof = random().unwrap();
        let target = "10.20.5.150:51231";
        let full = parse_invite(&format!("pmt3|{target}|{pin}|{proof}")).unwrap();
        let nearby = parse_invite(&format!("pmt2|{target}|{pin}")).unwrap();
        assert_eq!(full.select_source(&nets, wifi.addr).unwrap(), (wifi, true));
        assert_eq!(full.select_source(&nets, lan.addr).unwrap(), (lan, true));
        assert!(nearby.select_source(&nets, wifi.addr).is_err());
        assert!(
            full.select_source(&nets, Ipv4Addr::new(10, 1, 1, 1))
                .is_err()
        );
        assert!(full.select_source(&[wifi, wifi], wifi.addr).is_err());
        assert!(selected_networks(&json!({"network":wifi.token()}), nets.to_vec()).is_err());
        assert_eq!(routed(wifi, Ipv4Addr::new(10, 20, 5, 51)), Some(false));
        for addr in [
            "10.20.5.0",
            "10.20.5.127",
            "10.20.5.85",
            "8.8.8.8",
            "169.254.0.1",
        ] {
            assert!(routed(wifi, addr.parse().unwrap()).is_none());
        }
        for input in [
            format!("pmt3|{target}|{pin}"),
            format!("pmt3|{target}|{pin}|short"),
            format!("pmt2|{target}|{pin}|{proof}"),
            format!("pmt3|{target}|{pin}|{proof}|extra"),
            format!("pmt3|8.8.8.8:51231|{pin}|{proof}"),
            format!("pmt3|[::1]:51231|{pin}|{proof}"),
        ] {
            assert!(parse_invite(&input).is_err());
        }
    }
}
