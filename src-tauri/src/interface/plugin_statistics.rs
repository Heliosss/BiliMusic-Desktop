use crate::{
    infrastructure::{
        database::{Database, account_session},
        plugins::{Grant, plugin_statistics_authorized},
    },
    plugin_runtime::PluginFailure,
    sync::statistics::{PluginQuery, PluginQueryError, query_plugin},
};
use rusqlite::Connection;
use serde_json::Value;
use tauri::{AppHandle, Manager};

pub(super) fn authorize(grants: &[Grant], available: bool) -> Result<(), PluginFailure> {
    if !available {
        return Err(PluginFailure::new(
            "unsupported",
            "当前设备未提供此插件能力",
        ));
    }
    if !plugin_statistics_authorized(grants) {
        return Err(PluginFailure::new(
            "permission_denied",
            "插件未获得统计读取授权",
        ));
    }
    Ok(())
}

pub(super) fn query(
    app: &AppHandle,
    owner: &str,
    args: Vec<Value>,
) -> Result<Value, PluginFailure> {
    let database = app.state::<Database>();
    let busy = || PluginFailure::new("internal", "听歌统计暂时不可用");
    let connection = database.0.lock().map_err(|_| busy())?;
    let uid = super::media::profile(&database);
    query_connection(&connection, &uid, owner, args)
}

pub(super) fn query_connection(
    connection: &Connection,
    uid: &str,
    owner: &str,
    args: Vec<Value>,
) -> Result<Value, PluginFailure> {
    let invalid = || PluginFailure::new("invalid_argument", "统计查询范围或参数无效");
    let [input]: [Value; 1] = args.try_into().map_err(|_| invalid())?;
    let input: PluginQuery = serde_json::from_value(input).map_err(|_| invalid())?;
    let busy = || PluginFailure::new("internal", "听歌统计暂时不可用");
    if account_session(connection).map_err(|_| busy())? != owner {
        return Err(PluginFailure::new(
            "stale_context",
            "账号已切换，请重新查询统计",
        ));
    }
    query_plugin(connection, uid, owner, input).map_err(|error| match error {
        PluginQueryError::Invalid => invalid(),
        PluginQueryError::MissingHistory => PluginFailure::new(
            "unsupported",
            "该日期范围的逐日曲目历史已归档，请按整月查询，或改用日期或汇总维度",
        ),
        PluginQueryError::StaleCursor => {
            PluginFailure::new("conflict", "统计结果已变更，请从第一页重新查询")
        }
        PluginQueryError::Limit => {
            PluginFailure::new("limit_exceeded", "统计数据超出可精确表示的范围")
        }
        PluginQueryError::Database => busy(),
    })
}
