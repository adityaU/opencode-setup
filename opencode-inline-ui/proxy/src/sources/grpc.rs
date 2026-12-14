use std::path::PathBuf;

use bytes::{Buf, BufMut, Bytes};
use prost::Message as _;
use prost_reflect::{DescriptorPool, DynamicMessage, Kind, MessageDescriptor, MethodDescriptor};
use serde_json::{Value, json};
use tonic::{
    Request, Status,
    client::Grpc,
    codec::{Codec, DecodeBuf, Decoder, EncodeBuf, Encoder},
    transport::{Channel, ClientTlsConfig, Endpoint},
};
use tonic_reflection::pb::v1::{
    ServerReflectionRequest, ServerReflectionResponse, server_reflection_request::MessageRequest,
    server_reflection_response::MessageResponse,
};

use super::{MAX_BYTES, Result, TIMEOUT, expand_home};

async fn definition(
    channel: Option<&mut Grpc<Channel>>,
    service: &str,
    method: &str,
    files: &[PathBuf],
    imports: &[PathBuf],
    auth: Option<(&str, &str)>,
) -> Result<MethodDescriptor> {
    let descriptors = if files.is_empty() {
        let client = channel.ok_or("gRPC reflection requires a connected service.")?;
        match reflect(
            client,
            service,
            auth,
            "/grpc.reflection.v1.ServerReflection/ServerReflectionInfo",
        )
        .await
        {
            Ok(files) => files,
            Err(_) => {
                reflect(
                    client,
                    service,
                    auth,
                    "/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo",
                )
                .await?
            }
        }
    } else {
        protox::compile(
            files.iter().map(|p| expand_home(p)),
            imports.iter().map(|p| expand_home(p)),
        )
        .map_err(|_| "Could not compile the configured protobuf files.")?
    };
    let pool = DescriptorPool::from_file_descriptor_set(descriptors)
        .map_err(|_| "Invalid protobuf descriptors.")?;
    let service = pool
        .get_service_by_name(service)
        .ok_or("The configured protobuf service does not exist.")?;
    let method = service
        .methods()
        .find(|candidate| candidate.name() == method)
        .ok_or("The configured protobuf method does not exist.")?;
    if method.is_client_streaming() || method.is_server_streaming() {
        return Err("Live widgets support unary gRPC methods.");
    }
    Ok(method)
}

fn insert_auth<T>(request: &mut Request<T>, auth: Option<(&str, &str)>) -> Result<()> {
    if let Some((name, value)) = auth {
        let key = name
            .parse::<tonic::metadata::MetadataKey<tonic::metadata::Ascii>>()
            .map_err(|_| "Invalid gRPC metadata name.")?;
        let value = value
            .parse::<tonic::metadata::MetadataValue<tonic::metadata::Ascii>>()
            .map_err(|_| "Invalid gRPC credential metadata.")?;
        request.metadata_mut().insert(key, value);
    }
    Ok(())
}

async fn reflect(
    client: &mut Grpc<Channel>,
    service: &str,
    auth: Option<(&str, &str)>,
    path: &'static str,
) -> Result<prost_types::FileDescriptorSet> {
    client
        .ready()
        .await
        .map_err(|_| "The gRPC channel is not ready.")?;
    let mut request = Request::new(tokio_stream::once(ServerReflectionRequest {
        host: String::new(),
        message_request: Some(MessageRequest::FileContainingSymbol(service.into())),
    }));
    insert_auth(&mut request, auth)?;
    // The two reflection versions use the same protobuf field numbers.
    let codec =
        tonic_prost::ProstCodec::<ServerReflectionRequest, ServerReflectionResponse>::default();
    let mut stream = client
        .streaming(
            request,
            tonic::codegen::http::uri::PathAndQuery::from_static(path),
            codec,
        )
        .await
        .map_err(|_| "gRPC reflection is unavailable; configure proto_files.")?
        .into_inner();
    let response = stream
        .message()
        .await
        .map_err(|_| "gRPC reflection failed.")?;
    let Some(MessageResponse::FileDescriptorResponse(files)) =
        response.and_then(|message| message.message_response)
    else {
        return Err("The gRPC service was not found by reflection.");
    };
    let file = files
        .file_descriptor_proto
        .into_iter()
        .map(|bytes| {
            prost_types::FileDescriptorProto::decode(bytes.as_slice())
                .map_err(|_| "Invalid reflected protobuf descriptor.")
        })
        .collect::<Result<_>>()?;
    Ok(prost_types::FileDescriptorSet { file })
}

fn fields(message: &MessageDescriptor, depth: u8, remaining: &mut usize) -> Value {
    Value::Array(
        message
            .fields()
            .map_while(|field| {
                *remaining = remaining.checked_sub(1)?;
                let nested = if field.is_map() {
                    match field.kind() {
                        Kind::Message(entry) => Some(entry.map_entry_value_field().kind()),
                        _ => None,
                    }
                } else {
                    Some(field.kind())
                };
                let mut summary = json!({
                    "name": field.json_name(),
                    "type": match field.kind() {
                        Kind::Message(message) => message.full_name().to_owned(),
                        Kind::Enum(values) => values.full_name().to_owned(),
                        primitive => format!("{primitive:?}").to_ascii_lowercase(),
                    },
                    "repeated": field.is_list(),
                    "map": field.is_map(),
                });
                if depth > 0
                    && let Some(Kind::Message(child)) = nested
                    && let Some(summary) = summary.as_object_mut()
                {
                    summary.insert("fields".into(), fields(&child, depth - 1, remaining));
                }
                Some(summary)
            })
            .collect(),
    )
}

fn describe(descriptor: &MethodDescriptor) -> Value {
    json!({
        "kind": "grpc", "method": descriptor.full_name(),
        "input": fields(&descriptor.input(), 2, &mut 48),
        "output": fields(&descriptor.output(), 3, &mut 120),
    })
}

async fn connect(url: &reqwest::Url) -> Result<Grpc<Channel>> {
    let mut endpoint = Endpoint::from_shared(url.origin().ascii_serialization())
        .map_err(|_| "Invalid gRPC endpoint.")?
        .timeout(TIMEOUT);
    if url.scheme() == "https" {
        endpoint = endpoint
            .tls_config(ClientTlsConfig::new().with_webpki_roots())
            .map_err(|_| "Invalid gRPC TLS configuration.")?;
    }
    let channel = endpoint
        .connect()
        .await
        .map_err(|_| "Could not reach the configured gRPC service.")?;
    Ok(Grpc::new(channel)
        .max_decoding_message_size(MAX_BYTES)
        .max_encoding_message_size(MAX_BYTES))
}

pub struct Call<'a> {
    pub url: &'a reqwest::Url,
    pub service: &'a str,
    pub method: &'a str,
    pub files: &'a [PathBuf],
    pub imports: &'a [PathBuf],
    pub input: Option<&'a Value>,
    pub auth: Option<(&'a str, String)>,
}

pub async fn call(call: Call<'_>, describe_only: bool) -> Result<Value> {
    let auth = call
        .auth
        .as_ref()
        .map(|(name, value)| (*name, value.as_str()));
    let mut channel = if !describe_only || call.files.is_empty() {
        Some(connect(call.url).await?)
    } else {
        None
    };
    let descriptor = definition(
        channel.as_mut(),
        call.service,
        call.method,
        call.files,
        call.imports,
        auth,
    )
    .await?;
    if describe_only {
        return Ok(describe(&descriptor));
    }
    let mut client = channel.ok_or("The gRPC channel is not ready.")?;
    let message = match call.input {
        Some(input) => DynamicMessage::deserialize(descriptor.input(), input)
            .map_err(|_| "The configured gRPC request does not match its protobuf message.")?,
        None => DynamicMessage::new(descriptor.input()),
    };
    client
        .ready()
        .await
        .map_err(|_| "The gRPC channel is not ready.")?;
    let mut request = Request::new(Bytes::from(message.encode_to_vec()));
    insert_auth(&mut request, auth)?;
    let path = format!("/{}/{}", call.service, call.method)
        .parse()
        .map_err(|_| "Invalid gRPC service or method.")?;
    let bytes = client
        .unary(request, path, RawMessage)
        .await
        .map_err(|_| "The gRPC method returned an error.")?
        .into_inner();
    let output = DynamicMessage::decode(descriptor.output(), bytes)
        .map_err(|_| "Invalid protobuf response.")?;
    serde_json::to_value(output).map_err(|_| "Could not convert the protobuf response to JSON.")
}

struct RawMessage;

impl Codec for RawMessage {
    type Encode = Bytes;
    type Decode = Bytes;
    type Encoder = Self;
    type Decoder = Self;

    fn encoder(&mut self) -> Self {
        Self
    }
    fn decoder(&mut self) -> Self {
        Self
    }
}

impl Encoder for RawMessage {
    type Item = Bytes;
    type Error = Status;

    fn encode(&mut self, item: Bytes, dst: &mut EncodeBuf<'_>) -> std::result::Result<(), Status> {
        dst.put(item);
        Ok(())
    }
}

impl Decoder for RawMessage {
    type Item = Bytes;
    type Error = Status;

    fn decode(&mut self, src: &mut DecodeBuf<'_>) -> std::result::Result<Option<Bytes>, Status> {
        Ok(Some(src.copy_to_bytes(src.remaining())))
    }
}
