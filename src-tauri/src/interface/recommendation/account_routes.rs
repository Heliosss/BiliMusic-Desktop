//! Exercise the real account adapter and form encoding against a local upstream.
//! No device database, network account or live service is involved.
use super::*;
use crate::infrastructure::plugins::application_service_route;
use axum::{
    Form, Json, Router,
    http::{HeaderMap, Method, Uri},
};
use serde_json::json;
use std::{collections::BTreeMap, path::Path, sync::Arc};
use tokio::net::TcpListener;

#[tokio::test]
async fn account_routes_bind_the_saved_provider_id_and_project_only_public_response_fields() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let database = RecommendationDatabase::open_path(Path::new(":memory:")).unwrap();
    recommendation_store::insert_source(
        &mut database.lock().unwrap(),
        &NewSource {
            id: "internal-source",
            provider: "netease",
            provider_uid: "67890",
            nickname: "test",
            name: "test",
            cookie: "local-mock",
            csrf: "nonce",
            credential_token: "first",
            terms_accepted_at: None,
            now: 1,
        },
    )
    .unwrap();
    let state = Arc::new(RecommendationState {
        database: Ok(database),
        provider: Ok(NeteaseProvider::with_origin(&origin).unwrap()),
        web_login: Mutex::default(),
        web_login_cancel: tokio::sync::Notify::new(),
    });
    let upstream = state.clone();
    let app = Router::new().fallback(move |method:Method, uri:Uri, headers:HeaderMap, Form(form):Form<BTreeMap<String,String>>| {
        let state = upstream.clone();
        async move {
            assert_eq!(method,Method::POST);
            assert_eq!(headers["cookie"],"MUSIC_U=local-mock; __csrf=nonce");
            assert_eq!(form["csrf_token"],"nonce");
            if form.get("s").is_some_and(|value| value == "rotate") {
                // Simulate a re-login to the same UID while the upstream request is running.
                state.database().unwrap().lock().unwrap()
                    .execute("UPDATE recommendation_sources SET credential_token='next'",[]).unwrap();
            }
            Json(json!({
                "code":200,"url":uri.to_string(),"form":form,"cookie":"local-mock","auth":"secret",
                "profile":{"userId":67890,"avatarUrl":"cover","nickname":"me","phone":"private"},
                "data":[{"songId":41,"fileName":"private","simpleSong":{"id":42,"name":"Song",
                         "ar":[{"name":"Artist","private":"secret"}],"privilege":{"url":"stream"}}}],
                "playlist":{"trackIds":[{"id":42,"token":"private"}],"tracks":[{"id":42,"name":"Song","url":"stream"}]},
                "songs":[{"id":42,"name":"Song","url":"stream","ar":[{"name":"Artist","token":"secret"}]}],
                "ids":[42,43]
            }))
        }
    });
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for (id, path, params, required) in [
        ("account-profile", "nuser/account/get", json!({}), json!({})),
        (
            "cloud-songs",
            "v1/cloud/get",
            json!({"limit":200,"offset":100000}),
            json!({"limit":"200","offset":"100000"}),
        ),
        (
            "user-playlists",
            "user/playlist",
            json!({}),
            json!({"uid":"67890","limit":"200","offset":"0","includeVideo":"false"}),
        ),
        (
            "liked-songs",
            "song/like/get",
            json!({}),
            json!({"uid":"67890"}),
        ),
        (
            "recent-songs",
            "v1/play/record",
            json!({"type":1}),
            json!({"uid":"67890","type":"1"}),
        ),
        (
            "sub-artists",
            "artist/sublist",
            json!({}),
            json!({"total":"true"}),
        ),
        (
            "sub-albums",
            "album/sublist",
            json!({}),
            json!({"total":"true"}),
        ),
        (
            "playlist-detail",
            "v6/playlist/detail",
            json!({"id":105}),
            json!({"id":"105","n":"200","s":"0"}),
        ),
        (
            "song-detail",
            "v3/song/detail",
            json!({"c":[{"id":42},{"id":43}]}),
            json!({"c":r#"[{"id":42},{"id":43}]"#}),
        ),
        (
            "album-detail",
            "v1/album/105",
            json!({"id":"105"}),
            json!({}),
        ),
        (
            "artist-songs",
            "v1/artist/songs",
            json!({"id":105,"order":"time"}),
            json!({"id":"105","order":"time"}),
        ),
        (
            "daily-songs",
            "v3/discovery/recommend/songs",
            json!({}),
            json!({"limit":"30"}),
        ),
        (
            "daily-playlists",
            "v1/discovery/recommend/resource",
            json!({}),
            json!({}),
        ),
        ("personal-fm", "v1/radio/get", json!({}), json!({})),
        (
            "similar-songs",
            "v1/discovery/simiSong",
            json!({"songid":42}),
            json!({"songid":"42"}),
        ),
        ("toplist", "toplist", json!({}), json!({})),
        (
            "search",
            "cloudsearch/pc",
            json!({"s":"歌 & 声","type":1}),
            json!({"s":"歌 & 声","type":"1"}),
        ),
    ] {
        let route = application_service_route(&format!("netease.{id}")).unwrap();
        let read = route.prepare(None, params.as_object().unwrap()).unwrap();
        let raw = netease_account_read(&state, "internal-source", "first", read)
            .await
            .unwrap();
        assert_eq!(raw["url"], format!("/api/{path}"), "{id}");
        let form = &raw["form"];
        assert_eq!(form.get("uid"), required.get("uid"), "{id}");
        if id == "album-detail" {
            assert!(form.get("id").is_none());
        }
        for (name, value) in required.as_object().unwrap() {
            assert_eq!(&form[name], value, "{id}.{name}");
        }
        let out = route.filter_response(&raw).unwrap();
        for hidden in ["private", "secret", "local-mock", "nonce", "stream", "form"] {
            assert!(!out.to_string().contains(hidden), "{id}: {hidden}");
        }
        match id {
            "account-profile" => assert_eq!(
                out,
                json!({"profile":{"userId":67890,"nickname":"me","avatarUrl":"cover"}})
            ),
            "cloud-songs" => assert_eq!(
                out,
                json!({"data":[{"songId":41,"simpleSong":{"id":42,"name":"Song","ar":[{"name":"Artist"}]}}]})
            ),
            "playlist-detail" => assert_eq!(
                out,
                json!({"playlist":{"trackIds":[{"id":42}],"tracks":[{"id":42,"name":"Song"}]}})
            ),
            "song-detail" => assert_eq!(
                out,
                json!({"songs":[{"id":42,"name":"Song","ar":[{"name":"Artist"}]}]})
            ),
            "liked-songs" => assert_eq!(out, json!({"ids":[42,43]})),
            _ => {}
        }
    }
    let route = application_service_route("netease.search").unwrap();
    let read = || {
        route
            .prepare(None, json!({"s":"rotate","type":"1"}).as_object().unwrap())
            .unwrap()
    };
    for _ in 0..2 {
        let stale = netease_account_read(&state, "internal-source", "first", read())
            .await
            .unwrap_err();
        assert_eq!(stale.code, "recommendation_source_changed");
    }
    server.abort();
}
