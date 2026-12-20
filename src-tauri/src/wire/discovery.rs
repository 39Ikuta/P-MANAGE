//! mDNS is only a locator. The user independently checks the session fingerprint.
use mdns_sd::{IfKind, ServiceDaemon, ServiceEvent, ServiceInfo};
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr, SocketAddrV4},
    time::Duration,
};
use tokio::time::{Instant, timeout_at};

const SERVICE: &str = "_pmanage._tcp.local.";
const UNAVAILABLE: &str = "Nearby discovery is unavailable. Use a trusted invitation.";

struct Daemon(ServiceDaemon);
impl Daemon {
    fn scoped(interfaces: impl IntoIterator<Item = IpAddr>) -> Result<Self, String> {
        let daemon = Self(ServiceDaemon::new().map_err(|_| UNAVAILABLE)?);
        daemon
            .0
            .disable_interface(IfKind::All)
            .map_err(|_| UNAVAILABLE)?;
        for ip in interfaces {
            daemon
                .0
                .enable_interface(IfKind::Addr(ip))
                .map_err(|_| UNAVAILABLE)?;
        }
        Ok(daemon)
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.shutdown();
    }
}

pub struct Advertisement {
    daemon: Daemon,
    name: String,
}

impl Drop for Advertisement {
    fn drop(&mut self) {
        let _ = self.daemon.0.unregister(&self.name);
    }
}

pub fn advertise(addr: SocketAddr, alias: &str, invite: &str) -> Result<Advertisement, String> {
    // Never publish a copied invitation, even if the caller passes one by mistake.
    let public_prefix = format!("pmt2|{addr}|");
    let pin = invite.strip_prefix(&public_prefix).ok_or(UNAVAILABLE)?;
    if pin.len() != 64 || !pin.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(UNAVAILABLE.into());
    }
    let daemon = Daemon::scoped([addr.ip()])?;
    let props = HashMap::from([
        ("alias".to_string(), alias.to_string()),
        ("invite".to_string(), invite.to_string()),
    ]);
    // Use an ephemeral DNS name, never the logged-in user's computer name.
    let instance = format!("pmt-{}", addr.port());
    let info = ServiceInfo::new(
        SERVICE,
        &instance,
        &format!("{instance}.local."),
        addr.ip(),
        addr.port(),
        props,
    )
    .map_err(|_| UNAVAILABLE)?;
    let name = info.get_fullname().to_string();
    daemon.0.register(info).map_err(|_| UNAVAILABLE)?;
    Ok(Advertisement { daemon, name })
}

fn endpoint(invite: &str) -> Option<SocketAddrV4> {
    let (endpoint, pin) = invite.strip_prefix("pmt2|")?.split_once('|')?;
    if pin.len() != 64
        || !pin
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return None;
    }
    let addr: SocketAddrV4 = endpoint.parse().ok()?;
    ((addr.ip().is_private() || (cfg!(feature = "loopback-qa") && addr.ip().is_loopback()))
        && addr.port() != 0)
        .then_some(addr)
}

pub async fn discover(
    adapters: &[(std::net::Ipv4Addr, std::net::Ipv4Addr)],
) -> Result<Vec<(String, String)>, String> {
    if adapters.is_empty() {
        return Err("Connect to Wi-Fi or Ethernet to find sessions.".into());
    }
    let daemon = Daemon::scoped(adapters.iter().map(|(ip, _)| IpAddr::V4(*ip)))?;
    let events = daemon.0.browse(SERVICE).map_err(|_| UNAVAILABLE)?;
    let until = Instant::now() + Duration::from_secs(2);
    let mut rooms = HashMap::new();
    while rooms.len() < 32 && Instant::now() < until {
        let Ok(Ok(event)) = timeout_at(until, events.recv_async()).await else {
            break;
        };
        match event {
            ServiceEvent::ServiceResolved(info) => {
                let Some(alias) = info.get_property_val_str("alias") else {
                    continue;
                };
                let Some(invite) = info.get_property_val_str("invite") else {
                    continue;
                };
                let Some(addr) = endpoint(invite) else {
                    continue;
                };
                if alias.trim().is_empty()
                    || alias.len() > 48
                    || alias.chars().any(char::is_control)
                    || info.get_port() != addr.port()
                    || !info.get_addresses_v4().contains(addr.ip())
                    || !adapters
                        .iter()
                        .any(|(ip, mask)| *ip & *mask == *addr.ip() & *mask)
                {
                    continue;
                }
                rooms.insert(
                    info.get_fullname().to_string(),
                    (alias.to_owned(), invite.to_owned()),
                );
            }
            ServiceEvent::ServiceRemoved(_, name) => {
                rooms.remove(&name);
            }
            _ => {}
        }
    }
    let _ = daemon.0.stop_browse(SERVICE);
    let mut results: Vec<_> = rooms.into_values().collect();
    results.sort();
    results.dedup();
    Ok(results)
}

#[test]
fn discovery_rejects_off_lan_and_malformed_addresses() {
    let pin = "ab".repeat(32);
    for target in [
        "example.org:80",
        "8.8.8.8:22",
        #[cfg(not(feature = "loopback-qa"))]
        "127.0.0.1:1",
        "192.168.1.5:0",
        "[::1]:10",
    ] {
        assert!(endpoint(&format!("pmt2|{target}|{pin}")).is_none());
    }
    assert!(endpoint("pmt2|192.168.1.5:1234|deadbeef").is_none());
    assert_eq!(
        endpoint(&format!("pmt2|192.168.1.5:1234|{pin}"))
            .unwrap()
            .port(),
        1234
    );
}

#[tokio::test]
async fn loopback_advertises_only_the_alias_and_public_invitation() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let invite = format!("pmt2|{addr}|{}", "ab".repeat(32));
    // Both daemons opt in only to 127.0.0.1. This is a transport check, not permission
    // for production Join to accept loopback addresses.
    let private = format!("pmt3|{addr}|{}|{}", "ab".repeat(32), "cd".repeat(32));
    assert!(advertise(addr, "Cedar 1234", &private).is_err());
    let browser = Daemon::scoped([addr.ip()]).unwrap();
    let events = browser.0.browse(SERVICE).unwrap();
    let _ad = advertise(addr, "Cedar 1234", &invite).unwrap();
    let until = Instant::now() + Duration::from_secs(6);
    loop {
        let event = timeout_at(until, events.recv_async())
            .await
            .expect("Timed out waiting for the loopback mDNS record")
            .unwrap();
        if let ServiceEvent::ServiceResolved(info) = event {
            if info.get_port() != addr.port() {
                continue;
            }
            assert_eq!(info.get_property_val_str("invite"), Some(invite.as_str()));
            assert_eq!(info.get_property_val_str("alias"), Some("Cedar 1234"));
            assert_eq!(info.get_properties().len(), 2);
            assert!(
                info.get_addresses_v4()
                    .contains(&std::net::Ipv4Addr::LOCALHOST)
            );
            break;
        }
    }
}
