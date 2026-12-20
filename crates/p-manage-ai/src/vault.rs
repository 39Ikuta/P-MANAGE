use std::{collections::BTreeMap, path::{Path, PathBuf}};
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;
use crate::{Provider, ProviderStatus};

#[derive(Default, Serialize, Deserialize)]
struct Connection { key: String, model: String }
impl Drop for Connection { fn drop(&mut self) { self.key.zeroize(); } }
type Connections = BTreeMap<String, Connection>;

pub struct Vault { file: PathBuf }
impl Vault {
    pub fn new(directory: &Path) -> Self { Self { file: directory.join("ai").join("credentials.dpapi") } }
    fn load(&self) -> Result<Connections, String> {
        if !self.file.exists() { return Ok(Connections::new()); }
        let bytes = std::fs::read(&self.file).map_err(|_| "Cannot read saved AI connections.".to_string())?;
        if bytes.len() > 64 * 1024 { return Err("Saved AI connections are invalid.".into()); }
        let mut plain = unprotect(&bytes)?;
        let result = serde_json::from_slice(&plain).map_err(|_| "Saved AI connections are invalid.".to_string());
        plain.zeroize();
        result
    }
    fn write(&self, connections: &Connections) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(connections).map_err(|_| "Cannot encode AI connections.".to_string())?;
        let result = protect(&bytes);
        bytes.zeroize();
        let encrypted = result?;
        std::fs::create_dir_all(self.file.parent().unwrap()).map_err(|_| "Cannot create AI connection storage.".to_string())?;
        let temp = self.file.with_extension("tmp");
        std::fs::write(&temp, encrypted).map_err(|_| "Cannot save AI connections.".to_string())?;
        std::fs::rename(temp, &self.file).map_err(|_| "Cannot finish saving AI connections.".to_string())
    }
    pub fn status(&self) -> Result<Vec<ProviderStatus>, String> {
        let connections = self.load()?;
        Ok([Provider::Gemini, Provider::Openai].into_iter().map(|provider| {
            let entry = connections.get(provider.id());
            ProviderStatus { provider, configured: entry.is_some_and(|c| !c.key.is_empty()), model: entry.map(|c| c.model.clone()).unwrap_or_default() }
        }).collect())
    }
    pub fn save(&self, provider: Provider, key: Option<String>, model: String) -> Result<(), String> {
        if !model.is_empty() { crate::validate_model(&model)?; }
        let mut connections = self.load()?;
        let entry = connections.entry(provider.id().into()).or_default();
        if let Some(mut key) = key {
            let cleaned = key.trim();
            if cleaned.len() < 16 || cleaned.len() > 8192 || !cleaned.bytes().all(|c| c.is_ascii_graphic()) {
                key.zeroize(); return Err("Enter a valid API key without spaces or line breaks.".into());
            }
            entry.key.zeroize(); entry.key = cleaned.to_string(); key.zeroize();
        }
        if entry.key.is_empty() { return Err("Enter an API key before saving this connection.".into()); }
        entry.model = model;
        self.write(&connections)
    }
    pub fn remove(&self, provider: Provider) -> Result<(), String> {
        let mut connections = self.load()?; connections.remove(provider.id()); self.write(&connections)
    }
    pub fn credentials(&self, provider: Provider) -> Result<(zeroize::Zeroizing<String>, String), String> {
        let connections = self.load()?;
        let entry = connections.get(provider.id()).filter(|e| !e.key.is_empty()).ok_or("Add this provider's API key in AI connections first.")?;
        Ok((zeroize::Zeroizing::new(entry.key.clone()), entry.model.clone()))
    }
}

#[cfg(windows)]
#[repr(C)]
struct Blob { length: u32, data: *mut u8 }
#[cfg(windows)]
#[link(name = "crypt32")]
unsafe extern "system" {
    fn CryptProtectData(input: *const Blob, description: *const u16, entropy: *const Blob, reserved: *mut std::ffi::c_void, prompt: *mut std::ffi::c_void, flags: u32, output: *mut Blob) -> i32;
    fn CryptUnprotectData(input: *const Blob, description: *mut *mut u16, entropy: *const Blob, reserved: *mut std::ffi::c_void, prompt: *mut std::ffi::c_void, flags: u32, output: *mut Blob) -> i32;
}
#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" { fn LocalFree(memory: *mut std::ffi::c_void) -> *mut std::ffi::c_void; }

#[cfg(windows)]
fn crypt(input: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    let source = Blob { length: input.len().try_into().map_err(|_| "AI credential data is too large.")?, data: input.as_ptr() as *mut u8 };
    let mut output = Blob { length: 0, data: std::ptr::null_mut() };
    // DPAPI owns the output allocation. UI is forbidden and the scope remains the current Windows user.
    let ok = unsafe {
        if encrypt { CryptProtectData(&source, std::ptr::null(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), 1, &mut output) }
        else { CryptUnprotectData(&source, std::ptr::null_mut(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut(), 1, &mut output) }
    };
    if ok == 0 { return Err(if encrypt { "Windows could not protect the API key." } else { "Saved AI connections cannot be decrypted by this Windows user, or are damaged. The encrypted file was preserved." }.into()); }
    // SAFETY: successful DPAPI returns output.length bytes allocated by LocalAlloc.
    let result = unsafe { std::slice::from_raw_parts(output.data, output.length as usize).to_vec() };
    unsafe { if !encrypt { std::slice::from_raw_parts_mut(output.data, output.length as usize).zeroize(); } LocalFree(output.data.cast()); }
    Ok(result)
}
#[cfg(windows)]
fn protect(input: &[u8]) -> Result<Vec<u8>, String> { crypt(input, true) }
#[cfg(windows)]
fn unprotect(input: &[u8]) -> Result<Vec<u8>, String> { crypt(input, false) }
#[cfg(not(windows))]
fn protect(_: &[u8]) -> Result<Vec<u8>, String> { Err("Secure AI key storage currently requires Windows.".into()) }
#[cfg(not(windows))]
fn unprotect(_: &[u8]) -> Result<Vec<u8>, String> { Err("Secure AI key storage currently requires Windows.".into()) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[cfg(windows)]
    fn keys_are_encrypted_persistent_and_never_returned_in_status() {
        let root = tempfile::tempdir().unwrap(); let v = Vault::new(root.path());
        let key = "synthetic-test-key-not-a-real-key";
        v.save(Provider::Gemini, Some(key.into()), "gemini-test-model".into()).unwrap();
        let encrypted = std::fs::read(&v.file).unwrap();
        assert!(!encrypted.windows(key.len()).any(|bytes| bytes == key.as_bytes()));
        let status = serde_json::to_string(&v.status().unwrap()).unwrap(); assert!(!status.contains(key));
        assert_eq!(v.credentials(Provider::Gemini).unwrap().0.as_str(), key);
        v.save(Provider::Gemini, None, "gemini-another-model".into()).unwrap();
        assert_eq!(v.credentials(Provider::Gemini).unwrap().0.as_str(), key);
        v.remove(Provider::Gemini).unwrap(); assert!(!v.status().unwrap()[0].configured);
    }
    #[test]
    #[cfg(windows)]
    fn corrupt_credentials_are_preserved_and_not_silently_replaced() {
        let root=tempfile::tempdir().unwrap();let v=Vault::new(root.path());
        std::fs::create_dir_all(v.file.parent().unwrap()).unwrap(); std::fs::write(&v.file,b"damaged").unwrap();
        assert!(v.save(Provider::Openai,Some("synthetic-key-long-enough".into()),"gpt-test".into()).is_err());
        assert_eq!(std::fs::read(v.file).unwrap(),b"damaged");
    }
}
