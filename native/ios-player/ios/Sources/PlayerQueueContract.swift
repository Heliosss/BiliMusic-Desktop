import Foundation

struct PlayNextEntry: Decodable {
    let id: String
    let ticket: Int64
}

struct WidgetResume: Decodable {
    let id: String
    let position: Double
    let volume: Double
    let rate: Double
    let collectionRef: String?
}

struct QueueArgs: Decodable {
    let widgetResume: WidgetResume?
    let currentQueueEntryId: String?
    let offlineOnly: Bool?
    let accountSession: String?
    let version: Int64?
    let owner: String?
    let entryOrigins: [String: [String]]?
    let entryOrder: [String]?
    let playNextEntries: [PlayNextEntry]?
    let tracks: [QueueTrack]
    let repeatMode: String
    let shuffled: Bool
    let autoResume: Bool?
    let resumeThresholdSeconds: Double?
    let collectionPlayback: Bool?
}

struct ResolveRequest: Encodable {
    let diagnosticId: String?
    let initialErrorCode: String?
    let offlineOnly: Bool
    let visibilityScopes: [String]
    let accountSession: String?
    let profile: String
    let track: QueueTrack
    let restart: Bool
    let autoResume: Bool
    let resumeThresholdSeconds: Double
    let collectionPlayback: Bool
    let refresh: Bool
    let position: Double?
    let subtitles: Bool
    let subtitleLanguage: String
    let subtitleRevision: Int
}

struct ResolvedTrack: Decodable {
    let skip: Bool?
    let loudnessGainDb: Double?
    let url: String?
    let track: QueueTrack?
    let error: String?
    let errorCode: String?
    let upgradeUrl: String?
    let automaticResume: AutomaticResumePolicy?
    let position: Double?
    let entryId: String?
    let parts: [QueueTrack]?
    let lyrics: NativeSavedLyrics?
    let kind: String?
    let id: String?
    let timeline: NativeSavedLyrics?
    let subtitleRevision: Int?
    let accountSession: String?
}
