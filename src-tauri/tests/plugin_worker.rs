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

#[tokio::test]
async fn real_desktop_worker_single_timeout_keeps_runtime_alive_for_queued_and_later_calls() {
    use bilimusic_lib::plugin_runtime::{HostCallback, PluginCall, PluginFailure, PluginRuntime};
    use std::{
        path::Path,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        time::Duration,
    };

    const SOURCE: &str = r#"
        export function activate(sdk) {
            sdk.commands.bind('slow', async () => {
                await sdk.host.getInfo();
                return 'slow-done';
            });
            sdk.commands.bind('fast', async () => {
                const appearance = await sdk.workspace.getAppearance();
                return `fast:${appearance.theme}`;
            });
        }
    "#;

    let (slow_started_tx, mut slow_started_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let slow_cancelled = Arc::new(AtomicBool::new(false));
    let slow_completed = Arc::new(AtomicBool::new(false));
    let host: HostCallback = {
        let slow_cancelled = Arc::clone(&slow_cancelled);
        let slow_completed = Arc::clone(&slow_completed);
        Arc::new(move |mut call: PluginCall| {
            let slow_started_tx = slow_started_tx.clone();
            let slow_cancelled = Arc::clone(&slow_cancelled);
            let slow_completed = Arc::clone(&slow_completed);
            Box::pin(async move {
                match call.method.as_str() {
                    "host.getInfo" => {
                        struct CancelDrop {
                            signal: tokio::sync::watch::Receiver<bool>,
                            flag: Arc<AtomicBool>,
                        }
                        impl Drop for CancelDrop {
                            fn drop(&mut self) {
                                if *self.signal.borrow() {
                                    self.flag.store(true, Ordering::SeqCst);
                                }
                            }
                        }
                        let _guard = CancelDrop {
                            signal: call.cancelled.clone(),
                            flag: slow_cancelled,
                        };
                        let _ = slow_started_tx.send(());
                        tokio::select! {
                            _ = call.cancelled.changed() => {
                                Err(PluginFailure::new("cancelled", "downstream cancelled"))
                            }
                            _ = tokio::time::sleep(Duration::from_millis(600)) => {
                                slow_completed.store(true, Ordering::SeqCst);
                                Ok(json!({"platform": "test"}))
                            }
                        }
                    }
                    "workspace.getAppearance" => Ok(json!({"theme": "dark"})),
                    _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                }
            })
        })
    };

    let runtime = PluginRuntime::start_with_executable(
        Path::new(env!("CARGO_BIN_EXE_bilimusic-desktop")),
        SOURCE.into(),
        json!({"reason": "command"}),
        host,
    )
    .await
    .unwrap();

    let slow_deadline = tokio::time::Instant::now() + Duration::from_millis(200);
    let mut call_a = Box::pin(runtime.invoke_with_budget(
        "command",
        json!({"id": "slow", "args": null, "context": {"trigger": "menu"}}),
        Some(slow_deadline),
        Some("req-slow-a".into()),
    ));
    tokio::select! {
        result = &mut call_a => panic!("call A finished before starting host call: {result:?}"),
        started = slow_started_rx.recv() => assert!(started.is_some()),
    }

    tokio::time::sleep(Duration::from_millis(60)).await;
    let call_b = runtime.invoke(
        "command",
        json!({"id": "fast", "args": null, "context": {"trigger": "menu"}}),
    );

    let (result_a, result_b) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(call_a, call_b)
    })
    .await
    .unwrap();

    assert_eq!(result_a.unwrap_err().code, "timeout");
    assert!(slow_cancelled.load(Ordering::SeqCst));
    assert!(!slow_completed.load(Ordering::SeqCst));
    assert_eq!(result_b.unwrap(), json!("fast:dark"));
    assert!(runtime.is_running());

    let result_c = tokio::time::timeout(
        Duration::from_secs(2),
        runtime.invoke(
            "command",
            json!({"id": "fast", "args": null, "context": {"trigger": "menu"}}),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result_c, json!("fast:dark"));

    runtime.stop();
    runtime.closed().await;
}

#[tokio::test]
async fn real_desktop_worker_self_play_list_completes_before_reentrant_extension_browse_and_resolve()
 {
    use bilimusic_lib::plugin_runtime::{HostCallback, PluginCall, PluginFailure, PluginRuntime};
    use std::{
        path::Path,
        sync::{
            Arc, Mutex, OnceLock,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    const SOURCE: &str = r#"
        export function activate(sdk) {
            let browseCalls = 0;
            let resolveCalls = 0;
            sdk.extensions.provide({ contract: 'bilimusic.content.browse', version: 1 }, async ({ method, input }) => {
                if (method !== 'browse') throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
                browseCalls++;
                return {
                    directory: input.directory,
                    listRevision: 'r1',
                    reread: true,
                    total: 1,
                    items: [{ sourceEntryId: 'entry-37', title: 'Entry 37', artists: ['Artist'], playback: { kind: 'resolve', resolver: 'find' } }]
                };
            });
            sdk.extensions.provide({ contract: 'bilimusic.content.resolve', version: 1 }, async ({ method, input }) => {
                if (method !== 'resolve') throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
                resolveCalls++;
                return { kind: 'source', source: { provider: 'bilibili', videoId: 'BV1SELF00001', partId: '1' } };
            });
            sdk.commands.bind('play-self', async () => {
                const request = { snapshot: 'rank', sourceEntryId: 'entry-37' };
                const [first, second] = await Promise.all([
                    sdk.player.playList(request),
                    sdk.player.playList(request)
                ]);
                return { first, second };
            });
            sdk.commands.bind('counts', async () => ({ browseCalls, resolveCalls }));
        }
    "#;

    let play_calls = Arc::new(AtomicUsize::new(0));
    let runtime_slot: Arc<OnceLock<Arc<PluginRuntime>>> = Arc::new(OnceLock::new());
    let (command_done_tx, command_done_rx) = tokio::sync::oneshot::channel::<()>();
    let command_done_rx = Arc::new(Mutex::new(Some(command_done_rx)));
    let (post_done_tx, mut post_done_rx) = tokio::sync::mpsc::unbounded_channel::<(
        Result<Value, PluginFailure>,
        Result<Value, PluginFailure>,
    )>();
    let host: HostCallback = {
        let play_calls = Arc::clone(&play_calls);
        let runtime_slot = Arc::clone(&runtime_slot);
        let command_done_rx = Arc::clone(&command_done_rx);
        let post_done_tx = post_done_tx.clone();
        Arc::new(move |call: PluginCall| {
            let play_calls = Arc::clone(&play_calls);
            let runtime_slot = Arc::clone(&runtime_slot);
            let command_done_rx = Arc::clone(&command_done_rx);
            let post_done_tx = post_done_tx.clone();
            Box::pin(async move {
                match call.method.as_str() {
                    "player.playList" => {
                        let request = call.args.first().and_then(Value::as_object);
                        let snapshot = request
                            .and_then(|value| value.get("snapshot"))
                            .and_then(Value::as_str);
                        let source = request
                            .and_then(|value| value.get("sourceEntryId"))
                            .and_then(Value::as_str);
                        if snapshot != Some("rank") || source != Some("entry-37") {
                            return Err(PluginFailure::new(
                                "invalid_argument",
                                "unexpected playList request",
                            ));
                        }
                        let received = play_calls.fetch_add(1, Ordering::SeqCst) + 1;
                        if received == 1 {
                            let receiver =
                                command_done_rx.lock().expect("completion receiver").take();
                            if let Some(receiver) = receiver {
                                tokio::spawn(async move {
                                    let _ = receiver.await;
                                    let Some(runtime) = runtime_slot.get().cloned() else {
                                        let missing = || {
                                            PluginFailure::new(
                                                "internal",
                                                "plugin runtime unavailable",
                                            )
                                        };
                                        let _ = post_done_tx.send((Err(missing()), Err(missing())));
                                        return;
                                    };
                                    let browse = runtime.invoke(
                                        "extension",
                                        json!({
                                            "contract": "bilimusic.content.browse",
                                            "version": 1,
                                            "method": "browse",
                                            "input": {"directory": "rank"}
                                        }),
                                    );
                                    let resolve = runtime.invoke(
                                        "extension",
                                        json!({
                                            "contract": "bilimusic.content.resolve",
                                            "version": 1,
                                            "method": "resolve",
                                            "input": {"sourceEntryId": "entry-37"}
                                        }),
                                    );
                                    let (browse, resolve) = tokio::join!(browse, resolve);
                                    let _ = post_done_tx.send((browse, resolve));
                                });
                            }
                        }
                        Ok(json!({
                            "queueId": "q-self",
                            "revision": "q-self/1",
                            "current": "entry-37"
                        }))
                    }
                    "$register" | "$unregister" | "$subscribe" | "$unsubscribe" => Ok(Value::Null),
                    _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                }
            })
        })
    };

    let runtime = Arc::new(
        PluginRuntime::start_with_executable(
            Path::new(env!("CARGO_BIN_EXE_bilimusic-desktop")),
            SOURCE.into(),
            json!({"reason": "command"}),
            host,
        )
        .await
        .unwrap(),
    );
    assert!(runtime_slot.set(Arc::clone(&runtime)).is_ok());

    let command = tokio::time::timeout(
        Duration::from_secs(2),
        runtime.invoke(
            "command",
            json!({"id": "play-self", "args": null, "context": {"trigger": "menu"}}),
        ),
    )
    .await
    .expect("sdk.player.playList must not self-deadlock")
    .expect("play-self command failed");
    assert_eq!(command["first"]["queueId"], json!("q-self"));
    assert_eq!(command["second"]["queueId"], json!("q-self"));
    assert_eq!(command["first"]["revision"], json!("q-self/1"));
    assert_eq!(command["first"]["current"], json!("entry-37"));
    assert_eq!(command["second"]["revision"], json!("q-self/1"));
    assert_eq!(command["second"]["current"], json!("entry-37"));
    command_done_tx
        .send(())
        .expect("command completion receiver must be alive");

    let (browse, resolve) = tokio::time::timeout(Duration::from_secs(2), post_done_rx.recv())
        .await
        .expect("post-complete extension calls must not self-deadlock")
        .expect("post-complete task did not report");
    let browse = browse.expect("reentrant browse failed");
    let resolve = resolve.expect("reentrant resolve failed");
    assert_eq!(browse["directory"], json!("rank"));
    assert_eq!(browse["items"][0]["sourceEntryId"], json!("entry-37"));
    assert_eq!(resolve["kind"], json!("source"));
    assert_eq!(resolve["source"]["videoId"], json!("BV1SELF00001"));

    let counts = tokio::time::timeout(
        Duration::from_secs(2),
        runtime.invoke(
            "command",
            json!({"id": "counts", "args": null, "context": {"trigger": "menu"}}),
        ),
    )
    .await
    .expect("counts command must not self-deadlock")
    .expect("counts command failed");
    assert_eq!(counts, json!({"browseCalls": 1, "resolveCalls": 1}));
    assert_eq!(play_calls.load(Ordering::SeqCst), 2);
    assert!(runtime.is_running());

    runtime.stop();
    runtime.closed().await;
}

#[tokio::test]
async fn real_desktop_worker_reclaims_unrecoverable_hung_invocation_after_timeout() {
    use bilimusic_lib::plugin_runtime::{HostCallback, PluginFailure, PluginRuntime};
    use std::{path::Path, sync::Arc, time::Duration};

    const SOURCE: &str = r#"
        export function activate(sdk) {
            sdk.commands.bind('hang', () => {
                while (true) {}
            });
        }
    "#;

    let host: HostCallback = Arc::new(move |_| {
        Box::pin(async { Err(PluginFailure::new("unsupported", "unexpected host call")) })
    });

    let runtime = PluginRuntime::start_with_executable(
        Path::new(env!("CARGO_BIN_EXE_bilimusic-desktop")),
        SOURCE.into(),
        json!({"reason": "command"}),
        host,
    )
    .await
    .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_millis(120);
    let error = tokio::time::timeout(
        Duration::from_secs(3),
        runtime.invoke_with_budget(
            "command",
            json!({"id": "hang", "args": null, "context": {"trigger": "menu"}}),
            Some(deadline),
            Some("req-hang".into()),
        ),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(error.code, "timeout");

    tokio::time::timeout(Duration::from_secs(2), runtime.closed())
        .await
        .unwrap();
    assert!(!runtime.is_running());
}
