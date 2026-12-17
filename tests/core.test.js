'use strict';
/* Unity版 EditModeテスト（29件）のWeb版移植。判定仕様は同一。実行: node --test tests/core.test.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const C = require('../core.js');

const { DontRingSettings, RoundEngine, MatchManager, GamePhase, DefenseState, PhysicalSide,
    PlayerSlot, MatchMode, RoundWinner, WinReason, EngineEventKind } = C;

const DEF = 10, ATK = 20;

// 時刻検証付きテストは従来どおり250ms設定で固定する（既定値変更に影響されないように）
const SETTINGS_250 = new DontRingSettings(10000, 5, 2, 250);
function createReady(nowMs = 1000) {
    const e = new RoundEngine();
    e.startRound(SETTINGS_250.clone(), PlayerSlot.BottomPlayer, PhysicalSide.Bottom,
        PlayerSlot.TopPlayer, PhysicalSide.Top, nowMs);
    return e;
}
function createPlaying() {
    const e = createReady(1000);
    e.defenderTouchDown(DEF, PhysicalSide.Top, 1000);
    e.attackerReady(1100);
    const start = 4100;
    e.tick(start);
    assert.equal(e.Phase, GamePhase.Playing);
    assert.equal(e.DefenseState, DefenseState.Held);
    e.drainEvents();
    return { e, start };
}
const has = (evs, k) => evs.some(x => x.kind === k);

// ---------- 設定検証 ----------
test('default settings are valid with spec values', () => {
    const s = DontRingSettings.DEFAULT;
    assert.equal(s.RoundDurationMs, 10000);
    assert.equal(s.AttackCount, 5);
    assert.equal(s.ReleaseObligations, 2);
    assert.equal(s.MinReleaseMs, 0);
    assert.equal(s.isValid, true);
});
test('out of range settings are invalid', () => {
    assert.equal(new DontRingSettings(4000, 5, 2, 250).isValid, false);
    assert.equal(new DontRingSettings(31000, 5, 2, 250).isValid, false);
    assert.equal(new DontRingSettings(10000, 0, 2, 250).isValid, false);
    assert.equal(new DontRingSettings(10000, 21, 2, 250).isValid, false);
    assert.equal(new DontRingSettings(10000, 5, 0, 250).isValid, false);
    assert.equal(new DontRingSettings(10000, 5, 6, 250).isValid, false);
    assert.equal(new DontRingSettings(10000, 5, 2, -50).isValid, false);
    assert.equal(new DontRingSettings(10000, 5, 2, 0).isValid, true);
    assert.equal(new DontRingSettings(10000, 5, 2, 501).isValid, false);
    assert.equal(new DontRingSettings(5000, 1, 1, 150).isValid, true);
    assert.equal(new DontRingSettings(30000, 20, 5, 500).isValid, true);
});
test('obligation x minRelease reaching duration is invalid', () => {
    const s = new DontRingSettings(2000, 5, 5, 500);
    assert.ok(s.validate().some(x => x.includes('以上')));
});

// ---------- Ready / カウントダウン ----------
test('ready requires both; defender release aborts countdown', () => {
    const e = createReady(1000);
    e.attackerReady(1000);
    assert.equal(e.Phase, GamePhase.Ready);
    e.defenderTouchDown(DEF, PhysicalSide.Top, 1100);
    assert.equal(e.Phase, GamePhase.Countdown);
    e.defenderTouchUp(DEF, 1200);
    assert.equal(e.Phase, GamePhase.Ready);
    assert.equal(e.AttackerReadyFlag, false);
    e.defenderTouchDown(DEF, PhysicalSide.Top, 1300);
    assert.equal(e.Phase, GamePhase.Ready);
    e.attackerReady(1400);
    assert.equal(e.Phase, GamePhase.Countdown);
});
test('attack before play is ignored and not consumed', () => {
    const e = createReady(1000);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, 1000);
    e.defenderTouchDown(DEF, PhysicalSide.Top, 1100);
    e.attackerReady(1200);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, 2000);
    e.attackerTouchUp(ATK, 2100);
    e.tick(4200);
    assert.equal(e.Phase, GamePhase.Playing);
    assert.equal(e.AttacksRemaining, 5);
});
test('defender touch down on wrong side does not ready', () => {
    const e = createReady(1000);
    e.defenderTouchDown(DEF, PhysicalSide.Bottom, 1000);
    e.attackerReady(1100);
    assert.equal(e.Phase, GamePhase.Ready);
    assert.equal(e.DefenderReadyHeld, false);
});

// ---------- 攻撃判定 ----------
test('attack while held fails and consumes one', () => {
    const { e } = createPlaying();
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, 5000);
    assert.ok(has(e.drainEvents(), EngineEventKind.AttackAttemptFailed));
    assert.equal(e.AttacksRemaining, 4);
    assert.equal(e.Phase, GamePhase.Playing);
});
test('holding attack does not auto-fire when defense opens', () => {
    const { e, start } = createPlaying();
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, start + 900);
    e.drainEvents();
    e.defenderTouchUp(DEF, start + 1900);
    e.tick(start + 2400);
    const evs = e.drainEvents();
    assert.equal(e.Phase, GamePhase.Playing);
    assert.equal(has(evs, EngineEventKind.AttackAttemptSucceeded), false);
});
test('attack during locked release succeeds with bell', () => {
    const { e, start } = createPlaying();
    e.defenderTouchUp(DEF, start + 1900);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, start + 2000);
    const evs = e.drainEvents();
    assert.ok(has(evs, EngineEventKind.AttackAttemptSucceeded));
    assert.ok(has(evs, EngineEventKind.RoundEnded));
    assert.equal(e.Winner, RoundWinner.Attacker);
    assert.equal(e.Reason, WinReason.BellRung);
    assert.equal(e.Phase, GamePhase.RoundResult);
});
test('attack held from before play does not fire at start', () => {
    const e = createReady(1000);
    e.defenderTouchDown(DEF, PhysicalSide.Top, 1000);
    e.attackerReady(1100);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, 2000);
    e.tick(4100);
    e.defenderTouchUp(DEF, 5000);
    e.tick(6000);
    const evs = e.drainEvents();
    assert.equal(e.Phase, GamePhase.Playing);
    assert.equal(has(evs, EngineEventKind.AttackAttemptSucceeded), false);
    e.attackerTouchUp(ATK, 6100);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, 6200);
    assert.equal(e.Phase, GamePhase.RoundResult);
    assert.equal(e.Winner, RoundWinner.Attacker);
});
test('attacks depleted continue until timeout, defender wins', () => {
    const { e, start } = createPlaying();
    let t = start + 900;
    for (let i = 0; i < 5; i++) {
        e.attackerTouchDown(ATK, PhysicalSide.Bottom, t);
        e.attackerTouchUp(ATK, t + 50);
        t += 200;
    }
    assert.equal(e.AttacksRemaining, 0);
    e.defenderTouchUp(DEF, t + 100);
    e.tick(t + 400);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, t + 500);
    assert.equal(e.Phase, GamePhase.Playing);
    assert.equal(e.AttacksRemaining, 0);
    e.attackerTouchUp(ATK, t + 550);
    e.defenderTouchDown(DEF, PhysicalSide.Top, t + 600);
    e.defenderTouchUp(DEF, t + 700);
    e.tick(start + 10000);
    assert.equal(e.Winner, RoundWinner.Defender);
    assert.equal(e.Reason, WinReason.DefenseCompletedAtTimeout);
});

// ---------- 防御解除 ----------
test('recontact within min release does not restore', () => {
    const { e, start } = createPlaying();
    e.defenderTouchUp(DEF, start + 1900);
    e.defenderTouchDown(DEF, PhysicalSide.Top, start + 1950);
    e.tick(start + 2000);
    assert.equal(e.DefenseState, DefenseState.OpenLocked);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, start + 2050);
    assert.equal(e.Winner, RoundWinner.Attacker);
});
test('recontact held through unlock restores and counts once', () => {
    const { e, start } = createPlaying();
    e.defenderTouchUp(DEF, start + 1900);
    e.defenderTouchDown(DEF, PhysicalSide.Top, start + 1950);
    assert.equal(has(e.drainEvents(), EngineEventKind.DefenseRestored), false);
    e.tick(start + 2200);
    assert.equal(e.DefenseState, DefenseState.Held);
    assert.equal(e.ObligationsCompleted, 1);
});
test('long open counts once', () => {
    const { e, start } = createPlaying();
    e.defenderTouchUp(DEF, start + 1900);
    e.tick(start + 5000);
    assert.equal(e.ObligationsCompleted, 1);
    assert.equal(e.DefenseState, DefenseState.OpenFree);
    e.tick(start + 6000);
    assert.equal(e.ObligationsCompleted, 1);
});
test('recontact released before unlock counts once and stays OpenFree', () => {
    const { e, start } = createPlaying();
    e.defenderTouchUp(DEF, start + 1900);
    e.defenderTouchDown(DEF, PhysicalSide.Top, start + 1950);
    e.defenderTouchUp(DEF, start + 2000);
    e.tick(start + 2300);
    assert.equal(e.ObligationsCompleted, 1);
    assert.equal(e.DefenseState, DefenseState.OpenFree);
});
test('defense pointer exited opens; same finger re-entry does not restore', () => {
    const { e, start } = createPlaying();
    e.defenderPointerExited(DEF, start + 1900);
    assert.equal(e.IsDefenseOpen, true);
    e.defenderTouchDown(DEF, PhysicalSide.Top, start + 1950);
    assert.equal(e.DefenseState, DefenseState.OpenLocked);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, start + 2000);
    assert.equal(e.Winner, RoundWinner.Attacker);
});
test('extra fingers are ignored and not inherited', () => {
    const { e, start } = createPlaying();
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, start + 900);
    e.attackerTouchDown(21, PhysicalSide.Bottom, start + 1000);
    assert.equal(e.AttacksRemaining, 4);
    e.attackerTouchUp(ATK, start + 1100);
    e.defenderTouchDown(11, PhysicalSide.Top, start + 1200);
    e.defenderTouchUp(DEF, start + 1900);
    e.tick(start + 2400);
    assert.equal(e.DefenseState, DefenseState.OpenFree);
    e.attackerTouchUp(ATK, start + 2500);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, start + 2600);
    assert.equal(e.Winner, RoundWinner.Attacker);
});

// ---------- 期限・同時刻 ----------
test('timeout incomplete: attacker foul win, no bell', () => {
    const { e, start } = createPlaying();
    e.defenderTouchUp(DEF, start + 1900);
    e.tick(start + 2200);
    e.defenderTouchDown(DEF, PhysicalSide.Top, start + 2300);
    e.tick(start + 10000);
    const evs = e.drainEvents();
    assert.equal(e.Winner, RoundWinner.Attacker);
    assert.equal(e.Reason, WinReason.DefenseIncompleteAtTimeout);
    assert.equal(has(evs, EngineEventKind.AttackAttemptSucceeded), false);
});
test('unlock exactly at round end counts as completed', () => {
    const { e, start } = createPlaying();
    e.defenderTouchUp(DEF, start + 1900);
    e.tick(start + 2200);
    e.defenderTouchDown(DEF, PhysicalSide.Top, start + 2300);
    e.defenderTouchUp(DEF, start + 9750);
    e.tick(start + 10000);
    assert.equal(e.ObligationsCompleted, 2);
    assert.equal(e.Winner, RoundWinner.Defender);
    assert.equal(e.Reason, WinReason.DefenseCompletedAtTimeout);
});
test('attack exactly at round end is invalid', () => {
    const { e, start } = createPlaying();
    e.defenderTouchUp(DEF, start + 1900);
    e.tick(start + 2200);
    e.defenderTouchDown(DEF, PhysicalSide.Top, start + 2300);
    e.defenderTouchUp(DEF, start + 9750);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, start + 10000);
    assert.equal(e.Winner, RoundWinner.Defender);
    assert.equal(e.Phase, GamePhase.RoundResult);
});
test('simultaneous release and attack: defense processed first', () => {
    const { e, start } = createPlaying();
    const t = start + 1900;
    e.defenderTouchUp(DEF, t);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, t);
    assert.equal(e.Winner, RoundWinner.Attacker);
});
test('attack at unlock moment with pending contact fails', () => {
    const { e, start } = createPlaying();
    e.defenderTouchUp(DEF, start + 1900);
    e.defenderTouchDown(DEF, PhysicalSide.Top, start + 1950);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, start + 2150);
    assert.equal(e.Phase, GamePhase.Playing);
    assert.equal(e.DefenseState, DefenseState.Held);
    assert.equal(e.ObligationsCompleted, 1);
});
test('round result is finalized only once', () => {
    const { e, start } = createPlaying();
    e.defenderTouchUp(DEF, start + 1900);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, start + 2000);
    assert.equal(e.Phase, GamePhase.RoundResult);
    e.attackerTouchUp(ATK, start + 2100);
    e.attackerTouchDown(ATK, PhysicalSide.Bottom, start + 2200);
    e.tick(start + 20000);
    const evs = e.drainEvents();
    assert.equal(evs.filter(x => x.kind === EngineEventKind.RoundEnded).length, 1);
});

// ---------- 中断 ----------
test('interrupt cancels round without winner; rematch same roles', () => {
    const { e, start } = createPlaying();
    e.defenderTouchUp(DEF, start + 1900);
    e.interrupt(C.InterruptReason.TouchCanceled, start + 2000);
    assert.equal(e.Phase, GamePhase.Interrupted);
    assert.equal(e.HasWinner, false);
    const atk = e.AttackerPlayer, def = e.DefenderPlayer;
    e.restartSameRound(start + 3000);
    assert.equal(e.Phase, GamePhase.Ready);
    assert.equal(e.AttackerPlayer, atk);
    assert.equal(e.DefenderPlayer, def);
    assert.equal(e.AttacksRemaining, 5);
    assert.equal(e.ObligationsCompleted, 0);
});

// ---------- マッチ進行 ----------
test('free mode roles alternate, no cumulative finish', () => {
    const m = new MatchManager();
    m.begin(MatchMode.Free, DontRingSettings.DEFAULT.clone(), PlayerSlot.BottomPlayer);
    assert.equal(m.TotalRounds, 0);
    const r1 = m.startNextRound(0);
    assert.equal(r1.AttackerPlayer, PlayerSlot.BottomPlayer);
    m.commitRound(RoundWinner.Attacker);
    assert.equal(m.scoreOf(PlayerSlot.BottomPlayer), 1);
    assert.equal(m.IsFinished, false);
    const r2 = m.startNextRound(1000);
    assert.equal(r2.AttackerPlayer, PlayerSlot.TopPlayer);
    assert.equal(r2.AttackerSide, PhysicalSide.Top);
});
test('five rounds all played, asymmetry exposed', () => {
    const m = new MatchManager();
    m.begin(MatchMode.FiveRounds, DontRingSettings.DEFAULT.clone(), PlayerSlot.TopPlayer);
    assert.equal(m.attackRoundsFor(PlayerSlot.TopPlayer), 3);
    assert.equal(m.attackRoundsFor(PlayerSlot.BottomPlayer), 2);
    for (let r = 1; r <= 5; r++) { m.startNextRound(r * 1000); m.commitRound(RoundWinner.Attacker); }
    assert.equal(m.IsFinished, true);
    assert.equal(m.scoreOf(PlayerSlot.TopPlayer), 3);
    assert.equal(m.scoreOf(PlayerSlot.BottomPlayer), 2);
    assert.equal(m.MatchWinner, PlayerSlot.TopPlayer);
});
test('five rounds: start next without commit throws', () => {
    const m = new MatchManager();
    m.begin(MatchMode.FiveRounds, DontRingSettings.DEFAULT.clone(), PlayerSlot.BottomPlayer);
    m.startNextRound(0);
    assert.throws(() => m.startNextRound(1000));
});
test('ten rounds tie is draw', () => {
    const m = new MatchManager();
    m.begin(MatchMode.TenRounds, DontRingSettings.DEFAULT.clone(), PlayerSlot.BottomPlayer);
    for (let r = 1; r <= 10; r++) { m.startNextRound(r * 1000); m.commitRound(RoundWinner.Attacker); }
    assert.equal(m.IsFinished, true);
    assert.equal(m.scoreOf(PlayerSlot.BottomPlayer), 5);
    assert.equal(m.scoreOf(PlayerSlot.TopPlayer), 5);
    assert.equal(m.IsDraw, true);
    assert.equal(m.MatchWinner, null);
});
test('custom rounds validation', () => {
    const m = new MatchManager();
    assert.throws(() => m.begin(MatchMode.Custom, DontRingSettings.DEFAULT.clone(), PlayerSlot.BottomPlayer, 0));
    assert.throws(() => m.begin(MatchMode.Custom, DontRingSettings.DEFAULT.clone(), PlayerSlot.BottomPlayer, 11));
    m.begin(MatchMode.Custom, DontRingSettings.DEFAULT.clone(), PlayerSlot.BottomPlayer, 3);
    assert.equal(m.TotalRounds, 3);
});
