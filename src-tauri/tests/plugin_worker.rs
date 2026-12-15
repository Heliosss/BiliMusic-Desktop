#![cfg(desktop)]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};

struct Worker(Child);

impl Worker {
    fn launch() -> (Self, ChildStdin, ChildStdout) {
        let mut child = Command::new(env!("CARGO_BIN_EXE_bilimusic-desktop"))
            .arg("--bilimusic-plugin-worker")
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        (Self(child), input, output)
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn write_frame(writer: &mut impl Write, message: Value) {
    let bytes = serde_json::to_vec(&message).unwrap();
    writer
        .write_all(&(bytes.len() as u32).to_be_bytes())
        .unwrap();
    writer.write_all(&bytes).unwrap();
    writer.flush().unwrap();
}

fn read_frame(reader: &mut impl Read) -> Value {
    let mut size = [0; 4];
    reader.read_exact(&mut size).unwrap();
    let size = u32::from_be_bytes(size) as usize;
    assert!((1..=64 * 1024).contains(&size));
    let mut payload = vec![0; size];
    reader.read_exact(&mut payload).unwrap();
    serde_json::from_slice(&payload).unwrap()
}

#[test]
fn real_app_worker_runs_code_and_exchanges_scoped_calls_over_pipes() {
    let (_worker, mut input, mut output) = Worker::launch();
    write_frame(
        &mut input,
        json!({
            "type": "start", "protocol": 1, "activation": {"reason": "command"},
            "source": "export function activate(sdk) { sdk.commands.bind('transform', async (args) => ({title: args.title.toUpperCase(), version: (await sdk.host.getInfo()).hostApiVersion})) }",
        }),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"ready","protocol":1,"outcome":{"Ok":null}})
    );
    write_frame(
        &mut input,
        json!({
            "type":"invoke", "id":1, "method":"command",
            "args":{"id":"transform", "args":{"title":"hello"}, "context":{"trigger":"menu"}}
        }),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"call","id":1,"method":"host.getInfo","args":[]})
    );
    write_frame(
        &mut input,
        json!({"type":"complete","id":1,"outcome":{"Ok":{"hostApiVersion":1}}}),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"return","id":1,"outcome":{"Ok":{"title":"HELLO","version":1}}})
    );
}

#[test]
fn real_app_worker_reads_one_mebibyte_blob_through_sdk() {
    let (_worker, mut input, mut output) = Worker::launch();
    write_frame(
        &mut input,
        json!({
            "type": "start", "protocol": 1, "activation": {"reason": "command"},
            "source": r#"
                export function activate(sdk) {
                    sdk.commands.bind('read-big', async () => {
                        const bytes = await sdk.blob.read({readId: 'lease', offset: 0, length: 1048576});
                        let mismatched = 0;
                        for (let index = 0; index < bytes.length; index++) {
                            if (bytes[index] !== 0x24) mismatched++;
                        }
                        return {length: bytes.length, first: bytes[0], last: bytes[bytes.length - 1], mismatched};
                    });
                }
            "#,
        }),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"ready","protocol":1,"outcome":{"Ok":null}})
    );
    write_frame(
        &mut input,
        json!({
            "type": "invoke", "id": 1, "method": "command",
            "args": {"id": "read-big", "args": null, "context": {"trigger": "menu"}}
        }),
    );
    let call = read_frame(&mut output);
    assert_eq!(call["type"], "call");
    assert_eq!(call["method"], "blob.read");
    assert_eq!(
        call["args"],
        json!([{"readId": "lease", "offset": 0, "length": 1048576}])
    );
    let encoded = STANDARD.encode(vec![0x24u8; 1024 * 1024]);
    write_frame(
        &mut input,
        json!({"type": "complete", "id": call["id"], "outcome": {"Ok": {"$bytes": encoded}}}),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({
            "type": "return", "id": 1,
            "outcome": {"Ok": {"length": 1048576, "first": 36, "last": 36, "mismatched": 0}}
        })
    );
}

#[test]
fn real_app_worker_interrupts_one_plugin_without_affecting_another() {
    let (_blocked, mut input, mut output) = Worker::launch();
    write_frame(
        &mut input,
        json!({
            "type":"start", "protocol":1, "activation":{"reason":"event"},
            "source":"export function activate() { while (true) {} }"
        }),
    );
    let (_other, mut second_input, mut second_output) = Worker::launch();
    write_frame(
        &mut second_input,
        json!({
            "type":"start", "protocol":1, "activation":{"reason":"command"},
            "source":"export function activate() { return new TextDecoder().decode(new TextEncoder().encode('多端 🐈')) }"
        }),
    );
    assert_eq!(read_frame(&mut second_output)["outcome"]["Ok"], "多端 🐈");
    assert_eq!(read_frame(&mut output)["outcome"]["Err"]["code"], "timeout");
}

#[test]
fn real_app_worker_encodes_long_strings_into_a_subarray() {
    let (_worker, mut input, mut output) = Worker::launch();
    write_frame(
        &mut input,
        json!({
            "type":"start", "protocol":1, "activation":{"reason":"command"},
            "source": r#"
                export function activate() {
                    const text = 'a'.repeat(64) + '🐈';
                    const bytes = new Uint8Array(70).fill(255);
                    const target = bytes.subarray(1, 69);
                    const result = new TextEncoder().encodeInto(text, target);
                    return [result.read, result.written, bytes[0], bytes[69],
                        new TextDecoder().decode(target) === text];
                }
            "#
        }),
    );
    assert_eq!(
        read_frame(&mut output)["outcome"]["Ok"],
        json!([66, 68, 255, 255, true])
    );
}

#[test]
fn real_app_worker_prepares_storage_without_activating_or_entering_live_mode() {
    let (_worker, mut input, mut output) = Worker::launch();
    write_frame(
        &mut input,
        json!({
            "type": "start",
            "protocol": 1,
            "preparing": true,
            "activation": {"previousVersion": "1.0.0", "version": "1.1.0"},
            "source": r#"
                export function activate() { throw new Error('should run only after activation') }
                export async function migrateStorage(sdk, context) {
                    if (sdk.http || sdk.player || sdk.accounts) throw new Error('unexpected access')
                    await sdk.storage.commit({set: {version: context.version}});
                }
            "#,
        }),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"call","id":1,"method":"storage.commit","args":[{"set":{"version":"1.1.0"}}]})
    );
    write_frame(
        &mut input,
        json!({"type":"complete","id":1,"outcome":{"Ok":"staged-revision"}}),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"ready","protocol":1,"outcome":{"Ok":null}})
    );
    drop(input);
    assert_eq!(output.read(&mut [0_u8; 1]).unwrap(), 0);
}
