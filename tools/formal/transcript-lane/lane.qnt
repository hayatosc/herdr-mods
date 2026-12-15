// Transcript lane: requestRead, followFeed, and fetchAndApply in
// src/mods/agent-chat/mods/agent-chat/core/sync.ts.
// beforeImmediateWait applies a feed entry while an immediate read is in flight.
// afterImmediateWait is the wait at 07287f085e14d33dd34e3824ea5e414cc3c5e0c7:
// the entry waits, then a still-pending full page is applied.
// afterGenerationCheck drops a page that was pending when lane.applied moved.
// followFeed does that: it returns "again" when lane.applied changes during an await.
// One step is the code between awaits. A passing run is not a proof.

module lane {
  // #5 sleeps while lane.immediate is set and does not apply the feed entry.
  const waitsForImmediate: bool
  // A feed page that was already pending when a newer read landed is not applied.
  const holdsGeneration: bool

  var issued: int
  var applied: int
  var immediate: bool
  var immediateSeq: int
  // 0 nothing applied by this model, 1 a feed page, 2 a forced read.
  var shown: int
  // 0 no page, 1 a delta, 2 a full page.
  var feed: int
  // The pending page was published before the forced read completed.
  var stale: bool
  // 1 before a forced read is applied, 9 after.
  var rev: int
  var forceDone: bool
  var showedStale: bool

  action init = all {
    issued' = 1,
    applied' = 1,
    immediate' = false,
    immediateSeq' = 0,
    shown' = 0,
    feed' = 0,
    stale' = false,
    rev' = 1,
    forceDone' = false,
    showedStale' = false,
  }

  // The helper publishes one head. kind 1 is a delta, kind 2 is a full page.
  action publish(kind: int): bool = all {
    feed == 0,
    kind == 1 or kind == 2,
    feed' = kind,
    stale' = not(forceDone),
    issued' = issued,
    applied' = applied,
    immediate' = immediate,
    immediateSeq' = immediateSeq,
    shown' = shown,
    rev' = rev,
    forceDone' = forceDone,
    showedStale' = showedStale,
  }

  // requestRead while followFeed is watching and no immediate read is in flight.
  // fetchAndApply clears force and takes seq = ++lane.issued before the await.
  action requestForce = all {
    not(immediate),
    issued' = issued + 1,
    immediateSeq' = issued + 1,
    immediate' = true,
    applied' = applied,
    shown' = shown,
    feed' = feed,
    stale' = stale,
    rev' = rev,
    forceDone' = forceDone,
    showedStale' = showedStale,
  }

  // fetchAndApply after the await. A seq below lane.applied is dropped.
  action immediateReturns = all {
    immediate,
    immediate' = false,
    applied' = if (immediateSeq < applied) applied else immediateSeq,
    shown' = if (immediateSeq < applied) shown else 2,
    rev' = if (immediateSeq < applied) rev else 9,
    forceDone' = if (immediateSeq < applied) forceDone else true,
    issued' = issued,
    immediateSeq' = immediateSeq,
    feed' = feed,
    stale' = stale,
    showedStale' = showedStale,
  }

  // followFeed applies one pending entry, unless it is deferred or rejected.
  // A delta whose prevRev is not the shown rev is rejected. A full page is not.
  action applyFeed = all {
    feed > 0,
    not(waitsForImmediate) or not(immediate),
    not(holdsGeneration and forceDone and stale),
    issued' = if (feed == 1 and rev != 1) issued else issued + 1,
    applied' = if (feed == 1 and rev != 1) applied else issued + 1,
    shown' = if (feed == 1 and rev != 1) shown else 1,
    showedStale' = if (feed == 1 and rev != 1) showedStale else (showedStale or (forceDone and stale)),
    feed' = 0,
    stale' = false,
    immediate' = immediate,
    immediateSeq' = immediateSeq,
    rev' = rev,
    forceDone' = forceDone,
  }

  action stutter = all {
    issued' = issued,
    applied' = applied,
    immediate' = immediate,
    immediateSeq' = immediateSeq,
    shown' = shown,
    feed' = feed,
    stale' = stale,
    rev' = rev,
    forceDone' = forceDone,
    showedStale' = showedStale,
  }

  action step = any {
    publish(1),
    publish(2),
    requestForce,
    immediateReturns,
    applyFeed,
    stutter,
  }

  // An in-flight forced read is not discarded because a feed apply took a later number.
  invariant inFlightReadSurvives = not(immediate and immediateSeq > 0 and applied > immediateSeq)
  // A feed page that was already pending when the forced read landed is not what is shown afterwards.
  invariant forcedReadStays = not(showedStale)
}

// Pre-#5: followFeed applies the entry even while lane.immediate is set.
module beforeImmediateWait {
  import lane(waitsForImmediate = false, holdsGeneration = false).*
}

// #5: followFeed skips the apply while lane.immediate is set, then applies whatever is still pending.
module afterImmediateWait {
  import lane(waitsForImmediate = true, holdsGeneration = false).*
}

// A pending page is dropped once lane.applied moves during an await.
module afterGenerationCheck {
  import lane(waitsForImmediate = true, holdsGeneration = true).*
}
