use std::time::Duration;
use reqwest::{Client, header::{AUTHORIZATION, HeaderValue}, redirect::Policy};
use serde_json::{Value, json};
use crate::{Provider, validate_model};

pub struct ProviderClient { http: Client, gemini: String, openai: String }
impl ProviderClient {
    pub fn new() -> Result<Self, String> {
        Ok(Self { http: Client::builder().redirect(Policy::none()).connect_timeout(Duration::from_secs(12)).timeout(Duration::from_secs(90)).build().map_err(|_| "Cannot initialize the AI connection.")?, gemini:"https://generativelanguage.googleapis.com/v1beta".into(), openai:"https://api.openai.com/v1".into() })
    }
    fn request(&self, provider: Provider, key: &str, path: &str, post: bool) -> Result<reqwest::RequestBuilder, String> {
        let base = match provider { Provider::Gemini => &self.gemini, Provider::Openai => &self.openai };
        let url=format!("{base}/{path}");
        let request=if post {self.http.post(url)} else {self.http.get(url)};
        let (header, raw)=match provider { Provider::Gemini => ("x-goog-api-key",zeroize::Zeroizing::new(key.to_string())), Provider::Openai => (AUTHORIZATION.as_str(),zeroize::Zeroizing::new(format!("Bearer {key}"))) };
        let mut value=HeaderValue::from_str(&raw).map_err(|_| "The saved API key is not valid for an HTTP header.")?;
        value.set_sensitive(true);
        Ok(request.header(header,value))
    }
    async fn send(&self, provider: Provider, request: reqwest::RequestBuilder) -> Result<Value, String> {
        let mut response=request.send().await.map_err(|_| format!("Cannot contact {}. Check your internet connection and try again.",provider.label()))?;
        let status=response.status();
        if !status.is_success() {
            // Provider bodies can contain submitted content. Never echo them or credentials into the UI/log.
            return Err(match status.as_u16() {
                401|403=>format!("{} rejected the API key or its permissions. Check the key and account access.",provider.label()),
                429=>format!("{} quota or rate limit reached. Check the account's quota and retry later.",provider.label()),
                400|404=>format!("{} rejected this model or request (HTTP {}). Check the model ID and its API access.",provider.label(),status.as_u16()),
                _=>format!("{} request failed (HTTP {}). Try again later.",provider.label(),status.as_u16())
            });
        }
        let mut body=Vec::new();
        while let Some(chunk)=response.chunk().await.map_err(|_| "The AI response was interrupted. Try again.")? {
            if body.len()+chunk.len()>2*1024*1024 {return Err("The AI response exceeded the allowed size.".into());}
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&body).map_err(|_| "The AI provider returned an invalid response.".into())
    }
    pub async fn models(&self, provider: Provider, key: &str) -> Result<Vec<String>, String> {
        let request=self.request(provider,key,"models",false)?;
        let value=self.send(provider,if provider==Provider::Gemini {request.query(&[("pageSize",1000)])} else {request}).await?;
        parse_models(provider,&value)
    }
    pub async fn complete(&self, provider: Provider, key: &str, model: &str, instructions: &str, input: &str, test: bool) -> Result<String, String> {
        validate_model(model)?;
        let tokens=if test {2048} else {8192};
        let (path,body)=match provider {
            Provider::Gemini=>(format!("models/{model}:generateContent"),json!({"systemInstruction":{"parts":[{"text":instructions}]},"contents":[{"role":"user","parts":[{"text":input}]}],"generationConfig":{"responseMimeType":"application/json","maxOutputTokens":tokens}})),
            Provider::Openai=>("responses".into(),json!({"model":model,"instructions":instructions,"input":input,"store":false,"max_output_tokens":tokens}))
        };
        let request=self.request(provider,key,&path,true)?.json(&body);
        extract_text(provider,&self.send(provider,request).await?)
    }
}

fn parse_models(provider: Provider, value: &Value) -> Result<Vec<String>, String> {
    let values=value[if provider==Provider::Gemini {"models"} else {"data"}].as_array().ok_or("The provider did not return a model list.")?;
    let mut models=values.iter().filter_map(|entry| {
        if provider==Provider::Gemini && !entry["supportedGenerationMethods"].as_array().is_some_and(|methods| methods.iter().any(|m|m=="generateContent")) {return None;}
        let id=entry[if provider==Provider::Gemini {"name"} else {"id"}].as_str()?.trim_start_matches("models/");
        if validate_model(id).is_err() {return None;}
        if provider==Provider::Openai && !(id.starts_with("gpt-")||id.contains("codex")||id.as_bytes().first()==Some(&b'o')&&id.as_bytes().get(1).is_some_and(u8::is_ascii_digit)) {return None;}
        Some(id.to_string())
    }).collect::<Vec<_>>();
    models.sort();models.dedup();Ok(models)
}

fn extract_text(provider: Provider, value: &Value) -> Result<String, String> {
    if value["status"]=="incomplete"||value["status"]=="failed" {return Err("The AI response did not finish. Try a shorter request or a different model.".into());}
    let text=match provider {
        Provider::Gemini=>{
            let candidate=&value["candidates"][0];
            if candidate["finishReason"]=="MAX_TOKENS" {return Err("The AI response reached its length limit. Try a shorter request.".into());}
            candidate["content"]["parts"].as_array().map(|parts|parts.iter().filter(|p|p["thought"]!=true).filter_map(|p|p["text"].as_str()).collect::<Vec<_>>().join("\n")).unwrap_or_default()
        },
        Provider::Openai=>value["output"].as_array().map(|items|items.iter().flat_map(|item|item["content"].as_array().into_iter().flatten()).filter(|c|c["type"]=="output_text").filter_map(|c|c["text"].as_str()).collect::<Vec<_>>().join("\n")).unwrap_or_default()
    };
    if text.trim().is_empty() {Err("The provider returned no text. Check model compatibility or try another request.".into())} else {Ok(text)}
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read,Write};
    fn server(reply: &str, status: &str) -> (String,std::thread::JoinHandle<String>) {
        let listener=std::net::TcpListener::bind("127.0.0.1:0").unwrap();let address=format!("http://{}",listener.local_addr().unwrap());let reply=reply.to_string();let status=status.to_string();
        let handle=std::thread::spawn(move||{let(mut socket,_)=listener.accept().unwrap();socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();let mut bytes=Vec::new();let mut buffer=[0;4096];loop{let n=socket.read(&mut buffer).unwrap();bytes.extend_from_slice(&buffer[..n]);if n==0{break;}if let Some(end)=bytes.windows(4).position(|v|v==b"\r\n\r\n"){let header=String::from_utf8_lossy(&bytes[..end]);let length=header.lines().find_map(|l|{let(k,v)=l.split_once(':')?;if k.eq_ignore_ascii_case("content-length"){v.trim().parse::<usize>().ok()}else{None}}).unwrap_or(0);if bytes.len()>=end+4+length{break;}}}let answer=format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",reply.len());let _=socket.write_all(answer.as_bytes());String::from_utf8_lossy(&bytes).to_string()});(address,handle)
    }
    #[tokio::test]
    async fn authentication_is_in_headers_and_models_are_filtered() {
        for provider in [Provider::Gemini,Provider::Openai] {
            let reply=if provider==Provider::Gemini {r#"{"models":[{"name":"models/gemini-text","supportedGenerationMethods":["generateContent"]},{"name":"models/embedding","supportedGenerationMethods":["embedContent"]}]}"#} else {r#"{"data":[{"id":"gpt-text"},{"id":"gpt-test-codex"},{"id":"whisper-1"}]}"#};
            let(base,handle)=server(reply,"200 OK");let mut client=ProviderClient::new().unwrap();client.gemini=base.clone();client.openai=base;
            let models=client.models(provider,"synthetic-key").await.unwrap();assert!(!models.is_empty());assert!(!models.iter().any(|m|m.contains("embedding")||m.contains("whisper")));
            let request=handle.join().unwrap();assert!(request.contains("synthetic-key"));assert!(!request.lines().next().unwrap().contains("synthetic-key"));
        }
    }
    #[tokio::test]
    async fn error_bodies_never_echo_credentials_or_user_content() {
        let(base,handle)=server(r#"{"error":"synthetic-secret-and-private-notes"}"#,"401 Unauthorized");let mut client=ProviderClient::new().unwrap();client.openai=base;
        let error=client.models(Provider::Openai,"test-key").await.unwrap_err();assert!(!error.contains("synthetic-secret"));assert!(error.contains("API key"));handle.join().unwrap();
    }
    #[test]
    fn extracts_supported_text_shapes_and_rejects_incomplete_output() {
        assert_eq!(extract_text(Provider::Openai,&json!({"output":[{"content":[{"type":"output_text","text":"hello"}]}]})).unwrap(),"hello");
        assert_eq!(extract_text(Provider::Gemini,&json!({"candidates":[{"content":{"parts":[{"thought":true,"text":"hidden"},{"text":"hello"}]}}]})).unwrap(),"hello");
        assert!(extract_text(Provider::Openai,&json!({"status":"incomplete"})).is_err());
    }
    #[tokio::test]
    async fn generation_requests_follow_each_provider_wire_format() {
        for provider in [Provider::Gemini,Provider::Openai] {
            let reply=if provider==Provider::Gemini {json!({"candidates":[{"content":{"parts":[{"text":"{\"summary\":\"Ready\",\"actions\":[]}"}]}}]})} else {json!({"output":[{"content":[{"type":"output_text","text":"{\"summary\":\"Ready\",\"actions\":[]}"}]}]})};
            let(base,handle)=server(&reply.to_string(),"200 OK");let mut client=ProviderClient::new().unwrap();client.gemini=base.clone();client.openai=base;
            let text=client.complete(provider,"synthetic-private-key","test-model","Return JSON","office request",false).await.unwrap();assert!(text.contains("Ready"));
            let request=handle.join().unwrap();let(_,body)=request.split_once("\r\n\r\n").unwrap();let body:Value=serde_json::from_str(body).unwrap();assert!(!body.to_string().contains("synthetic-private-key"));
            if provider==Provider::Gemini {assert!(request.starts_with("POST /models/test-model:generateContent "));assert_eq!(body["generationConfig"]["responseMimeType"],"application/json");}
            else {assert!(request.starts_with("POST /responses "));assert_eq!(body["model"],"test-model");assert_eq!(body["store"],false);}
        }
    }
    #[tokio::test]
    async fn redirects_are_not_followed_and_large_responses_are_rejected() {
        let(base,handle)=server("{}","302 Found\r\nLocation: http://127.0.0.1:1/not-allowed");let mut client=ProviderClient::new().unwrap();client.openai=base;
        assert!(client.models(Provider::Openai,"synthetic-private-key").await.unwrap_err().contains("302"));handle.join().unwrap();
        let(base,handle)=server(&"x".repeat(2*1024*1024+1),"200 OK");client.openai=base;
        assert!(client.models(Provider::Openai,"synthetic-private-key").await.unwrap_err().contains("allowed size"));handle.join().unwrap();
    }
}
