//! Returning guests prove possession of a project-specific key. A valid proof
//! identifies a conversation and does not grant admission to a workspace.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::{
    hmac,
    signature::{self, Ed25519KeyPair, KeyPair},
};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::Path,
};
use windows::{
    Win32::{
        Foundation::{HLOCAL, LocalFree},
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    },
    core::PCWSTR,
};

const STORAGE: &str = "Cannot access the Together identity for this Windows user.";
const DPAPI: &str = "Windows could not protect or restore Together data for this user.";
const INVALID_PROOF: &str = "Cannot verify the returning guest.";
const SEED: &str = "together-identity-v1.dpapi";

pub(super) fn protect(data: &[u8]) -> Result<Vec<u8>> {
    dpapi(data, true)
}

pub(super) fn unprotect(data: &[u8]) -> Result<Vec<u8>> {
    dpapi(data, false)
}

fn dpapi(data: &[u8], encrypt: bool) -> Result<Vec<u8>> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into().map_err(|_| DPAPI)?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: the input is read-only for this synchronous call. On success
    // Windows supplies cbData bytes in a LocalAlloc buffer. Keep current-user
    // scope, disallow prompts, clear decrypted bytes and free the buffer once.
    unsafe {
        if encrypt {
            CryptProtectData(
                &input,
                PCWSTR::null(),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
        .map_err(|_| DPAPI)?;
        if output.pbData.is_null() {
            return Err(DPAPI.into());
        }
        let bytes = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let copy = bytes.to_vec();
        if !encrypt {
            bytes.zeroize();
        }
        let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
        Ok(copy)
    }
}

fn install_seed(dir: &Path) -> Result<Zeroizing<Vec<u8>>> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| STORAGE)?;
    let path = dir.join(SEED);
    match File::open(&path) {
        Ok(file) => {
            let mut sealed = Vec::new();
            file.take(8193)
                .read_to_end(&mut sealed)
                .map_err(|_| STORAGE)?;
            if sealed.is_empty() || sealed.len() > 8192 {
                return Err(STORAGE.into());
            }
            let seed = Zeroizing::new(unprotect(&sealed)?);
            if seed.len() != 32 {
                return Err(STORAGE.into());
            }
            Ok(seed)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            fs::create_dir_all(dir).map_err(|_| STORAGE)?;
            let mut seed = Zeroizing::new(vec![0u8; 32]);
            getrandom::fill(seed.as_mut_slice()).map_err(|_| STORAGE)?;
            let sealed = protect(&seed)?;
            // Never replace an existing identity, even if a second process
            // created one after the initial read.
            let mut file = File::create_new(path).map_err(|_| STORAGE)?;
            file.write_all(&sealed)
                .and_then(|_| file.sync_all())
                .map_err(|_| STORAGE)?;
            Ok(seed)
        }
        Err(_) => Err(STORAGE.into()),
    }
}

fn transcript(project: &str, challenge: &str, pin: &str) -> Result<Vec<u8>> {
    if [project, challenge, pin]
        .iter()
        .any(|v| v.is_empty() || v.len() > 1024)
    {
        return Err(INVALID_PROOF.into());
    }
    // Tuple encoding preserves field boundaries for arbitrary project identifiers.
    serde_json::to_vec(&("p-manage/together/guest-proof/v1", project, challenge, pin))
        .map_err(|_| INVALID_PROOF.into())
}

pub(super) fn prove(dir: &Path, project: &str, challenge: &str, pin: &str) -> Result<Value> {
    let message = transcript(project, challenge, pin)?;
    let master = install_seed(dir)?;
    let mut context = hmac::Context::with_key(&hmac::Key::new(hmac::HMAC_SHA256, &master));
    context.update(b"p-manage/together/guest-key/v1\0");
    context.update(project.as_bytes());
    let seed = context.sign();
    let pair = Ed25519KeyPair::from_seed_unchecked(seed.as_ref()).map_err(|_| STORAGE)?;
    Ok(json!({
        "key": STANDARD.encode(pair.public_key().as_ref()),
        "signature": STANDARD.encode(pair.sign(&message).as_ref()),
    }))
}

pub(super) fn verify(proof: &Value, project: &str, challenge: &str, pin: &str) -> Result<String> {
    let message = transcript(project, challenge, pin)?;
    let field = |name: &str, size: usize| -> Result<Vec<u8>> {
        let value = proof[name]
            .as_str()
            .filter(|s| s.len() == size.div_ceil(3) * 4)
            .ok_or(INVALID_PROOF)?;
        let bytes = STANDARD.decode(value).map_err(|_| INVALID_PROOF)?;
        if bytes.len() != size {
            return Err(INVALID_PROOF.into());
        }
        Ok(bytes)
    };
    let key = field("key", 32)?;
    let sig = field("signature", 64)?;
    signature::UnparsedPublicKey::new(&signature::ED25519, &key)
        .verify(&message, &sig)
        .map_err(|_| INVALID_PROOF)?;
    Ok(Sha256::digest(&key)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_round_trip_and_tamper_detection() {
        let data = b"private test history\0\xff";
        let mut encrypted = protect(data).unwrap();
        assert_ne!(encrypted.as_slice(), data);
        assert_eq!(unprotect(&encrypted).unwrap(), data);
        *encrypted.last_mut().unwrap() ^= 1;
        assert!(unprotect(&encrypted).is_err());
    }

    #[test]
    fn stable_identity_is_scoped_to_project_and_proof_to_handshake() {
        let dir = std::env::temp_dir().join(format!("pmt-identity-{}", random().unwrap()));
        let proof = prove(&dir, "A", "nonce1", "pin1").unwrap();
        let id = verify(&proof, "A", "nonce1", "pin1").unwrap();
        assert_eq!(id.len(), 64);
        let next = prove(&dir, "A", "nonce2", "pin2").unwrap();
        assert_eq!(id, verify(&next, "A", "nonce2", "pin2").unwrap());
        let other = prove(&dir, "B", "nonce1", "pin1").unwrap();
        assert_ne!(id, verify(&other, "B", "nonce1", "pin1").unwrap());
        assert!(verify(&proof, "A", "nonce2", "pin1").is_err());
        assert!(verify(&proof, "A", "nonce1", "pin2").is_err());
        assert!(verify(&proof, "B", "nonce1", "pin1").is_err());
        let mut changed = proof;
        changed["key"] = other["key"].clone();
        assert!(verify(&changed, "A", "nonce1", "pin1").is_err());
        assert!(verify(&json!({}), "A", "nonce1", "pin1").is_err());

        let path = dir.join(SEED);
        fs::write(&path, b"damaged").unwrap();
        assert!(prove(&dir, "A", "nonce1", "pin1").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"damaged");
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
