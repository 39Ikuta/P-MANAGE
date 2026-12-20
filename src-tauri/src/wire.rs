//! Native Together transport. No OS trust-store changes, webview sockets or HTTP routes.
//! The caller checks the peer subnet, rate-limits handshakes and owns application admission.
mod discovery;
mod interfaces;
pub use interfaces::{Network, route_source};
pub use discovery::discover;
#[cfg(not(test))]
pub use discovery::advertise;
#[cfg(not(any(test, feature = "loopback-qa")))]
pub use interfaces::networks;

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tokio::{
    net::{TcpSocket, TcpStream},
    time::timeout,
};
use tokio_rustls::{
    TlsAcceptor, TlsConnector, TlsStream,
    rustls::{
        self, ClientConfig, DigitallySignedStruct, ServerConfig, SignatureScheme,
        client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
        crypto::{ring, verify_tls13_signature},
        pki_types::{CertificateDer, PrivatePkcs8KeyDer, ServerName, UnixTime},
    },
};
use tokio_tungstenite::{
    WebSocketStream, accept_hdr_async_with_config, client_async_with_config,
    tungstenite::{
        Message,
        handshake::server::{ErrorResponse, Request, Response},
        protocol::WebSocketConfig,
    },
};

const REQUEST_LIMIT: usize = 1024 * 1024;
const RESPONSE_LIMIT: usize = 16 * REQUEST_LIMIT;
const TIMEOUT: Duration = Duration::from_secs(6);
const HOST: &str = "together.local";
const TLS_ERROR: &str = "Could not initialize the secure connection.";
const LOST: &str = "Connection to the other computer was lost.";

// Keep the native client and host on the same explicit TLS provider as the app's
// Windows build, independent of which provider another crate initializes first.
#[expect(
    deprecated,
    reason = "ring supports conventional TLS 1.3, not post-quantum groups"
)]
fn provider() -> rustls::crypto::CryptoProvider {
    ring::default_provider()
}

fn fingerprint(der: &CertificateDer<'_>) -> String {
    Sha256::digest(der.as_ref())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[derive(Clone)]
pub struct Identity {
    pub pin: String,
    acceptor: TlsAcceptor,
}

impl Identity {
    pub fn new() -> Result<Self, String> {
        let key = rcgen::generate_simple_self_signed(vec![HOST.into()]).map_err(|_| TLS_ERROR)?;
        let cert = key.cert.der().clone();
        let pin = fingerprint(&cert);
        let pk = PrivatePkcs8KeyDer::from(key.signing_key.serialize_der());
        let config = ServerConfig::builder_with_provider(Arc::new(provider()))
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|_| TLS_ERROR)?
            .with_no_client_auth()
            .with_single_cert(vec![cert], pk.into())
            .map_err(|_| TLS_ERROR)?;
        Ok(Self {
            pin,
            acceptor: TlsAcceptor::from(Arc::new(config)),
        })
    }
}

// The invite authenticates exactly one ephemeral certificate. The TLS CertificateVerify
// signature below is still required to prove possession of the corresponding private key.
#[derive(Debug)]
struct Pin(String);
impl ServerCertVerifier for Pin {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if !chain.is_empty() || fingerprint(leaf) != self.0 {
            return Err(rustls::Error::InvalidCertificate(
                rustls::CertificateError::ApplicationVerificationFailure,
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("TLS 1.3 required".into()))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            signature,
            &provider().signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn bounds(max_bytes: usize) -> Option<WebSocketConfig> {
    Some(
        WebSocketConfig::default()
            .max_message_size(Some(max_bytes))
            .max_frame_size(Some(max_bytes)),
    )
}

fn native_only(request: &Request, response: Response) -> Result<Response, ErrorResponse> {
    if request.headers().contains_key("origin") || request.uri() != "/together/v2" {
        let mut reject = ErrorResponse::new(None);
        *reject.status_mut() = tokio_tungstenite::tungstenite::http::StatusCode::FORBIDDEN;
        return Err(reject);
    }
    Ok(response)
}

pub async fn accept(stream: TcpStream, identity: &Identity) -> Result<Socket, String> {
    timeout(TIMEOUT, async {
        stream.set_nodelay(true).map_err(|_| LOST)?;
        let tls = identity
            .acceptor
            .accept(stream)
            .await
            .map_err(|_| TLS_ERROR)?;
        let ws = accept_hdr_async_with_config(
            TlsStream::Server(tls),
            native_only,
            bounds(REQUEST_LIMIT),
        )
        .await
        .map_err(|_| LOST)?;
        Ok(Socket {
            ws,
            limit: RESPONSE_LIMIT,
        })
    })
    .await
    .map_err(|_| "Secure handshake timed out.")?
}

pub async fn connect(local_ip: Ipv4Addr, addr: SocketAddr, pin: &str) -> Result<Socket, String> {
    timeout(TIMEOUT, async {
        let config = ClientConfig::builder_with_provider(Arc::new(provider()))
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|_| TLS_ERROR)?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Pin(pin.into())))
            .with_no_client_auth();
        // Pin the source as well. A competing VPN route or adapter must not silently
        // become the source of a guest connection after the subnet check.
        let socket = TcpSocket::new_v4().map_err(|_| LOST)?;
        socket
            .bind((local_ip, 0).into())
            .map_err(|_| "Selected network is no longer available.")?;
        let stream = socket
            .connect(addr)
            .await
            .map_err(|_| "Cannot reach the host. Check that sharing is active and the network and firewall allow connections between these PCs.")?;
        stream.set_nodelay(true).map_err(|_| LOST)?;
        let name = ServerName::try_from(HOST).map_err(|_| TLS_ERROR)?;
        let tls = TlsConnector::from(Arc::new(config))
            .connect(name, stream)
            .await
            .map_err(|_| "Cannot verify this host. Check the invitation with the host.")?;
        let (ws, _) = client_async_with_config(
            "wss://together.local/together/v2",
            TlsStream::Client(tls),
            bounds(RESPONSE_LIMIT),
        )
        .await
        .map_err(|_| LOST)?;
        Ok(Socket {
            ws,
            limit: REQUEST_LIMIT,
        })
    })
    .await
    .map_err(|_| "Host connection timed out. Check the route between Wi-Fi and Ethernet, firewall rules and guest network isolation.")?
}

pub struct Socket {
    ws: WebSocketStream<TlsStream<TcpStream>>,
    limit: usize,
}

impl Socket {
    pub async fn send(&mut self, v: &Value) -> Result<(), String> {
        let data = serde_json::to_string(v).map_err(|_| "Invalid Together message.")?;
        if data.len() > self.limit {
            return Err("Together message exceeds the size limit.".into());
        }
        timeout(TIMEOUT, self.ws.send(Message::Text(data.into())))
            .await
            .map_err(|_| LOST)?
            .map_err(|_| LOST.into())
    }

    pub async fn recv(&mut self) -> Result<Value, String> {
        match self.ws.next().await {
            Some(Ok(Message::Text(data))) => {
                serde_json::from_str(&data).map_err(|_| "Invalid Together message.".into())
            }
            _ => Err(LOST.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn pinned_connection_roundtrip_and_wrong_identity() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let identity = Identity::new().unwrap();
        let pin = identity.pin.clone();
        let server = tokio::spawn(async move {
            let mut s = accept(listener.accept().await.unwrap().0, &identity)
                .await
                .unwrap();
            let v = s.recv().await.unwrap();
            s.send(&v).await.unwrap();
            assert!(
                accept(listener.accept().await.unwrap().0, &identity)
                    .await
                    .is_err()
            );
        });
        let mut socket = connect(Ipv4Addr::LOCALHOST, addr, &pin).await.unwrap();
        assert!(
            socket
                .send(&json!("x".repeat(REQUEST_LIMIT)))
                .await
                .is_err()
        );
        let fixture = json!({"hello":"Two PCs ✓"});
        socket.send(&fixture).await.unwrap();
        assert_eq!(socket.recv().await.unwrap(), fixture);
        let wrong = Identity::new().unwrap().pin;
        assert_ne!(wrong, pin);
        assert!(
            connect(Ipv4Addr::LOCALHOST, addr, &wrong)
                .await
                .err()
                .unwrap()
                .contains("verify")
        );
        server.await.unwrap();
    }

    #[test]
    fn reject_browser_origin_and_non_protocol_routes() {
        for uri in ["/", "/together/v2?password=test", "/admin"] {
            let req = Request::builder().uri(uri).body(()).unwrap();
            assert!(native_only(&req, Response::new(())).is_err());
        }
        let req = Request::builder()
            .uri("/together/v2")
            .header("Origin", "null")
            .body(())
            .unwrap();
        assert!(native_only(&req, Response::new(())).is_err());
    }
}
