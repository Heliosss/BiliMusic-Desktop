export function createSeqId(prefix = 'id') {
  let counter = 0
  return () => `${prefix}-${++counter}`
}

const track = (id, bvid, cid, extra = {}) => ({
  id,
  source: {provider: 'bilibili', bvid, cid, page: 1},
  title: `Track ${id}`,
  durationSeconds: 180,
  liked: false,
  ...extra
})

const content = (sourceEntryId, title) => ({sourceEntryId, title})

const songA = track('bilibili:BV_DUP_A:1', 'BV_DUP_A', 1, {title: 'Duplicate Song A'})
const songB = track('bilibili:BV_DUP_B:2', 'BV_DUP_B', 2, {title: 'Song B'})
const replacementTrack = track('bilibili:BV_DUP_C:3', 'BV_DUP_C', 3, {title: 'Replacement Track'})

export const duplicateSelectionAndManualRebindSample = {
  tracks: {songA, songB, replacementTrack},
  input: {
    entries: [
      {sourceEntryId: songA.id, track: songA},
      {sourceEntryId: songB.id, track: songB},
      {sourceEntryId: songA.id, track: songA}
    ],
    selection: {kind: 'track', trackId: songA.id, occurrenceIndex: 1},
    get nextId() {
      return createSeqId('dup')
    }
  },
  expected: {
    queueEntryIds: ['dup-1', 'dup-2', 'dup-3'],
    selectedIndex: 2,
    selectedEntryId: 'dup-3',
    selectedTrackId: songA.id,
    replacementTrack,
    reboundOccurrence: {
      queueEntryId: 'dup-3',
      sourceEntryId: songA.id,
      bindingVersion: 1,
      status: 'ready',
      track: replacementTrack,
      manual: true
    },
    untouchedOccurrence: {
      queueEntryId: 'dup-1',
      sourceEntryId: songA.id,
      bindingVersion: 0,
      status: 'ready',
      track: songA
    }
  }
}

const part1 = track('bilibili:BV_HIDDEN:1', 'BV_HIDDEN', 1, {title: 'Part 1'})
const part2 = track('bilibili:BV_HIDDEN:2', 'BV_HIDDEN', 2, {title: 'Part 2'})
const part3 = track('bilibili:BV_HIDDEN:3', 'BV_HIDDEN', 3, {title: 'Part 3'})
const hiddenCheckpoint = {bvid: 'BV_HIDDEN', cid: 2, positionMs: 42000}
const wholeGroup = track('bilibili:BV_GROUP:0', 'BV_GROUP', 0, {title: 'Whole BV', resolveParts: true})
const nextVideo = track('bilibili:BV_NEXT:5', 'BV_NEXT', 5, {title: 'Next Video'})

export const hiddenPartCheckpointSample = {
  input: {
    entries: [
      {sourceEntryId: part1.id, track: part1},
      {sourceEntryId: part2.id, track: part2, hidden: true},
      {sourceEntryId: part3.id, track: part3}
    ],
    selection: {kind: 'checkpoint', checkpoint: hiddenCheckpoint},
    get nextId() {
      return createSeqId('hidden')
    }
  },
  expected: {
    queueEntryIds: ['hidden-1', 'hidden-2', 'hidden-3'],
    selectedEntryId: 'hidden-3',
    selectedTrackId: part3.id,
    startAt: 0,
    resumeCheckpoint: false,
    visibleTracks: [part1, part3]
  },
  wrapAround: {
    input: {
      entries: [
        {sourceEntryId: part1.id, track: part1},
        {sourceEntryId: part2.id, track: part2, hidden: true},
        {sourceEntryId: part3.id, track: part3, hidden: true}
      ],
      selection: {kind: 'checkpoint', checkpoint: {bvid: 'BV_HIDDEN', cid: 3, positionMs: 42000}},
      get nextId() {
        return createSeqId('wrap')
      }
    },
    expected: {
      queueEntryIds: ['wrap-1', 'wrap-2', 'wrap-3'],
      selectedEntryId: 'wrap-1',
      selectedTrackId: part1.id,
      startAt: 0,
      resumeCheckpoint: false,
      visibleTracks: [part1]
    }
  },
  hiddenWholeBv: {
    input: {
      entries: [
        {sourceEntryId: wholeGroup.id, track: wholeGroup, hidden: true},
        {sourceEntryId: nextVideo.id, track: nextVideo}
      ],
      selection: {kind: 'checkpoint', checkpoint: {bvid: 'BV_GROUP', cid: 2, positionMs: 60000}},
      get nextId() {
        return createSeqId('whole')
      }
    },
    expected: {
      queueEntryIds: ['whole-1', 'whole-2'],
      selectedEntryId: 'whole-2',
      selectedTrackId: nextVideo.id,
      startAt: 0,
      resumeCheckpoint: false,
      visibleTracks: [nextVideo]
    }
  },
  allHidden: {
    input: {
      entries: [
        {sourceEntryId: part1.id, track: part1, hidden: true},
        {sourceEntryId: part2.id, track: part2, hidden: true}
      ],
      selection: {kind: 'checkpoint', checkpoint: hiddenCheckpoint},
      get nextId() {
        return createSeqId('allhidden')
      }
    },
    expected: null
  }
}

const replaceA = track('bilibili:BV_REPLACE_A:1', 'BV_REPLACE_A', 1, {title: 'Replace A'})
const replaceB = track('bilibili:BV_REPLACE_B:2', 'BV_REPLACE_B', 2, {title: 'Replace B'})
const replaceC = track('bilibili:BV_REPLACE_C:3', 'BV_REPLACE_C', 3, {title: 'Replace C'})

export const replaceQueueOnlySample = {
  input: {
    entries: [
      {sourceEntryId: replaceA.id, track: replaceA},
      {sourceEntryId: replaceB.id, track: replaceB},
      {sourceEntryId: replaceC.id, track: replaceC}
    ],
    selection: {kind: 'first'},
    mode: 'replace-queue',
    get nextId() {
      return createSeqId('replace')
    }
  },
  expected: {
    mode: 'replace-queue',
    queueEntryIds: ['replace-1', 'replace-2', 'replace-3'],
    selectedEntryId: 'replace-1',
    selectedTrackId: replaceA.id,
    startAt: undefined,
    resumeCheckpoint: false,
    visibleTracks: [replaceA, replaceB, replaceC]
  }
}

const manualTrack = track('bilibili:BV_MANUAL:1', 'BV_MANUAL', 1, {title: 'Manual Binding'})
const autoTrack = track('bilibili:BV_AUTO:2', 'BV_AUTO', 2, {title: 'Automatic Binding'})

export const manualBindingPreservedSample = {
  input: {
    entries: [
      {sourceEntryId: 'manual-source', sourceId: 'source-manual', track: manualTrack, manual: true, bindingVersion: 2},
      {sourceEntryId: autoTrack.id, sourceId: 'source-auto', track: autoTrack}
    ],
    selection: {kind: 'first'},
    get nextId() {
      return createSeqId('manual')
    }
  },
  expected: {
    manualOccurrence: {
      queueEntryId: 'manual-1',
      sourceEntryId: 'manual-source',
      sourceId: 'source-manual',
      track: manualTrack,
      manual: true,
      bindingVersion: 2,
      status: 'ready'
    },
    autoOccurrence: {
      queueEntryId: 'manual-2',
      sourceEntryId: autoTrack.id,
      sourceId: 'source-auto',
      track: autoTrack,
      bindingVersion: 0,
      status: 'ready'
    }
  }
}

const readyA = track('bilibili:BV_PENDING_A:1', 'BV_PENDING_A', 1, {title: 'Ready A'})
const readyC = track('bilibili:BV_PENDING_C:3', 'BV_PENDING_C', 3, {title: 'Ready C'})

export const pendingEntriesOrderSample = {
  input: {
    entries: [
      {sourceEntryId: 'ready-a', track: readyA},
      {sourceEntryId: 'pending-b', content: content('pending-b', 'Pending B')},
      {sourceEntryId: 'ready-c', track: readyC},
      {sourceEntryId: 'pending-d', content: content('pending-d', 'Pending D')}
    ],
    selection: {kind: 'sourceEntry', sourceEntryId: 'pending-b'},
    get nextId() {
      return createSeqId('pending')
    }
  },
  expected: {
    queueEntryIds: ['pending-1', 'pending-2', 'pending-3', 'pending-4'],
    sourceEntryIds: ['ready-a', 'pending-b', 'ready-c', 'pending-d'],
    statuses: ['ready', 'pending', 'ready', 'pending'],
    queueCurrent: 'pending-2',
    selectedEntryId: 'pending-2',
    selectedTrackId: undefined,
    visibleTracks: [readyA, readyC]
  }
}
