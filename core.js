/*
 * DON'T RING! Web版コアロジック
 * Unity版（Assets/DontRing/Core）の移植。判定仕様は同一。
 * 時刻は単調増加ミリ秒（long相当）で、描画フレーム数には依存しない。
 * 同時刻のイベントは「防御解除→解除カウント確定→攻撃」の順に処理される。
 */
(function (global) {
    'use strict';

    var GamePhase = Object.freeze({
        Home: 'Home', Ready: 'Ready', Countdown: 'Countdown', Playing: 'Playing',
        RoundResult: 'RoundResult', MatchResult: 'MatchResult', Interrupted: 'Interrupted'
    });
    var DefenseState = Object.freeze({ Held: 'Held', OpenLocked: 'OpenLocked', OpenFree: 'OpenFree' });
    var PhysicalSide = Object.freeze({ Bottom: 'Bottom', Top: 'Top' });
    var PlayerSlot = Object.freeze({ BottomPlayer: 'BottomPlayer', TopPlayer: 'TopPlayer' });
    var MatchMode = Object.freeze({ Free: 'Free', FiveRounds: 'FiveRounds', TenRounds: 'TenRounds', Custom: 'Custom' });
    var RoundWinner = Object.freeze({ Attacker: 'Attacker', Defender: 'Defender' });
    var WinReason = Object.freeze({
        BellRung: 'BellRung',
        DefenseCompletedAtTimeout: 'DefenseCompletedAtTimeout',
        DefenseIncompleteAtTimeout: 'DefenseIncompleteAtTimeout'
    });
    var InterruptReason = Object.freeze({
        TouchCanceled: 'TouchCanceled', FocusLost: 'FocusLost', Backgrounded: 'Backgrounded'
    });
    var EngineEventKind = Object.freeze({
        AttackerReadyChanged: 'AttackerReadyChanged',
        CountdownStarted: 'CountdownStarted',
        CountdownAborted: 'CountdownAborted',
        PlayingStarted: 'PlayingStarted',
        DefenseOpened: 'DefenseOpened',
        DefenseUnlockCounted: 'DefenseUnlockCounted',
        DefenseRestored: 'DefenseRestored',
        AttackAttemptFailed: 'AttackAttemptFailed',
        AttackAttemptSucceeded: 'AttackAttemptSucceeded',
        RoundEnded: 'RoundEnded',
        RoundInterrupted: 'RoundInterrupted'
    });

    function sideOf(slot) { return slot === PlayerSlot.BottomPlayer ? PhysicalSide.Bottom : PhysicalSide.Top; }
    function otherSlot(slot) { return slot === PlayerSlot.BottomPlayer ? PlayerSlot.TopPlayer : PlayerSlot.BottomPlayer; }
    function displayName(slot) { return slot === PlayerSlot.BottomPlayer ? 'プレイヤー1（下）' : 'プレイヤー2（上）'; }

    // ---------------- 設定 ----------------
    function DontRingSettings(roundDurationMs, attackCount, releaseObligations, minReleaseMs) {
        this.RoundDurationMs = roundDurationMs;
        this.AttackCount = attackCount;
        this.ReleaseObligations = releaseObligations;
        this.MinReleaseMs = minReleaseMs;
    }
    DontRingSettings.MinRoundDurationMs = 5000;
    DontRingSettings.MaxRoundDurationMs = 30000;
    DontRingSettings.DefaultRoundDurationMs = 10000;
    DontRingSettings.MinAttackCount = 1;
    DontRingSettings.MaxAttackCount = 20;
    DontRingSettings.DefaultAttackCount = 5;
    DontRingSettings.MinReleaseObligations = 1;
    DontRingSettings.MaxReleaseObligations = 5;
    DontRingSettings.DefaultReleaseObligations = 2;
    DontRingSettings.MinMinReleaseMs = 150;
    DontRingSettings.MaxMinReleaseMs = 500;
    DontRingSettings.DefaultMinReleaseMs = 250;

    DontRingSettings.DEFAULT = new DontRingSettings(10000, 5, 2, 250);

    DontRingSettings.prototype.clone = function () {
        return new DontRingSettings(this.RoundDurationMs, this.AttackCount, this.ReleaseObligations, this.MinReleaseMs);
    };
    DontRingSettings.prototype.validate = function () {
        var errors = [];
        if (this.RoundDurationMs < 5000 || this.RoundDurationMs > 30000)
            errors.push('制限時間は5〜30秒の範囲で指定してください。');
        if (this.AttackCount < 1 || this.AttackCount > 20)
            errors.push('攻撃回数は1〜20回の範囲で指定してください。');
        if (this.ReleaseObligations < 1 || this.ReleaseObligations > 5)
            errors.push('解除義務は1〜5回の範囲で指定してください。');
        if (this.MinReleaseMs < 150 || this.MinReleaseMs > 500)
            errors.push('最低解除時間は150〜500msの範囲で指定してください。');
        if (this.ReleaseObligations * this.MinReleaseMs >= this.RoundDurationMs)
            errors.push('解除義務×最低解除時間が制限時間以上になる設定はできません。');
        return errors;
    };
    Object.defineProperty(DontRingSettings.prototype, 'isValid', {
        get: function () { return this.validate().length === 0; }
    });
    Object.defineProperty(DontRingSettings.prototype, 'RoundSeconds', {
        get: function () { return this.RoundDurationMs / 1000; }
    });
    DontRingSettings.fromSeconds = function (roundSeconds, attackCount, releaseObligations, minReleaseMs) {
        return new DontRingSettings(roundSeconds * 1000, attackCount, releaseObligations, minReleaseMs);
    };
    DontRingSettings.tryCreate = function (roundDurationMs, attackCount, releaseObligations, minReleaseMs) {
        var s = new DontRingSettings(roundDurationMs, attackCount, releaseObligations, minReleaseMs);
        var errors = s.validate();
        if (errors.length > 0) return { ok: false, settings: s, error: errors[0] };
        return { ok: true, settings: s, error: null };
    };

    // ---------------- ラウンドエンジン ----------------
    var COUNTDOWN_MS = 3000;
    var NO_POINTER = -1;

    function RoundEngine() {
        this._events = [];
        this._ignored = new Set();
        this.Settings = DontRingSettings.DEFAULT.clone();
        this.Phase = GamePhase.Home;
        this.DefenseState = DefenseState.OpenFree;

        this.AttackerPlayer = PlayerSlot.BottomPlayer;
        this.DefenderPlayer = PlayerSlot.TopPlayer;
        this.AttackerSide = PhysicalSide.Bottom;
        this.DefenderSide = PhysicalSide.Top;

        this.LastTimeMs = 0;
        this.CountdownEndMs = -1;
        this.RoundStartMs = -1;
        this.RoundEndMs = -1;
        this.DefenseOpenedAtMs = -1;
        this.DefenseUnlockAtMs = -1;

        this.AttackerReadyFlag = false;
        this.DefenderReadyHeld = false;
        this.AttacksRemaining = this.Settings.AttackCount;
        this.ObligationsCompleted = 0;

        this.DefenderPointerId = NO_POINTER;
        this.PendingContactPointerId = NO_POINTER;
        this.AttackerPointerId = NO_POINTER;

        this.Winner = null;
        this.Reason = null;
        this.HasWinner = false;
    }
    Object.defineProperty(RoundEngine.prototype, 'ObligationsRequired', {
        get: function () { return this.Settings ? this.Settings.ReleaseObligations : 0; }
    });
    Object.defineProperty(RoundEngine.prototype, 'IsDefenseOpen', {
        get: function () { return this.Phase === GamePhase.Playing && this.DefenseState !== DefenseState.Held; }
    });
    Object.defineProperty(RoundEngine.prototype, 'IsPlaying', {
        get: function () { return this.Phase === GamePhase.Playing; }
    });

    RoundEngine.prototype._resetRoundState = function (nowMs) {
        this._events.length = 0;
        this._ignored.clear();
        this.LastTimeMs = nowMs;
        this.CountdownEndMs = -1;
        this.RoundStartMs = -1;
        this.RoundEndMs = -1;
        this.DefenseOpenedAtMs = -1;
        this.DefenseUnlockAtMs = -1;
        this.AttackerReadyFlag = false;
        this.DefenderReadyHeld = false;
        this.AttacksRemaining = this.Settings.AttackCount;
        this.ObligationsCompleted = 0;
        this.DefenderPointerId = NO_POINTER;
        this.PendingContactPointerId = NO_POINTER;
        this.AttackerPointerId = NO_POINTER;
        this.DefenseState = DefenseState.OpenFree;
        this.HasWinner = false;
        this.Winner = null;
        this.Reason = null;
    };

    RoundEngine.prototype.startRound = function (settings, attackerPlayer, attackerSide, defenderPlayer, defenderSide, nowMs) {
        if (!settings) throw new Error('settings が必要です。');
        var errors = settings.validate();
        if (errors.length > 0) throw new Error('無効な設定: ' + errors[0]);
        if (attackerPlayer === defenderPlayer) throw new Error('攻撃側と防御側は別人でなければなりません。');
        if (attackerSide === defenderSide) throw new Error('攻撃側と防御側の画面側は異ななければなりません。');
        this.Settings = settings.clone();
        this.AttackerPlayer = attackerPlayer;
        this.AttackerSide = attackerSide;
        this.DefenderPlayer = defenderPlayer;
        this.DefenderSide = defenderSide;
        this._resetRoundState(nowMs);
        this.Phase = GamePhase.Ready;
    };

    RoundEngine.prototype.restartSameRound = function (nowMs) {
        if (this.Phase !== GamePhase.Interrupted) throw new Error('中断状態でなければ restartSameRound は呼べません。');
        this._resetRoundState(nowMs);
        this.Phase = GamePhase.Ready;
    };

    RoundEngine.prototype._clampTime = function (nowMs) {
        if (nowMs < this.LastTimeMs) nowMs = this.LastTimeMs;
        this.LastTimeMs = nowMs;
        return nowMs;
    };
    RoundEngine.prototype._emit = function (kind, timeMs, extra) {
        var e = {
            kind: kind, timeMs: timeMs,
            winner: null, reason: null,
            obligationsCompleted: 0, attacksRemaining: 0, interruptReason: null
        };
        if (extra) Object.assign(e, extra);
        this._events.push(e);
    };
    RoundEngine.prototype.drainEvents = function () {
        var copy = this._events.slice();
        this._events.length = 0;
        return copy;
    };
    RoundEngine.prototype.tick = function (nowMs) { this._advanceTo(nowMs); };
    RoundEngine.prototype.timeRemainingMs = function (nowMs) {
        if (this.Phase !== GamePhase.Playing || this.RoundEndMs < 0) return 0;
        var t = nowMs < this.LastTimeMs ? this.LastTimeMs : nowMs;
        var r = this.RoundEndMs - t;
        return r < 0 ? 0 : r;
    };
    RoundEngine.prototype.countdownRemainingMs = function (nowMs) {
        if (this.Phase !== GamePhase.Countdown || this.CountdownEndMs < 0) return 0;
        var t = nowMs < this.LastTimeMs ? this.LastTimeMs : nowMs;
        var r = this.CountdownEndMs - t;
        return r < 0 ? 0 : r;
    };

    RoundEngine.prototype.attackerReady = function (nowMs) {
        nowMs = this._advanceTo(nowMs);
        if (this.Phase !== GamePhase.Ready || this.AttackerReadyFlag) return;
        this.AttackerReadyFlag = true;
        this._emit(EngineEventKind.AttackerReadyChanged, nowMs, { attacksRemaining: this.AttacksRemaining });
        this._tryStartCountdown(nowMs);
    };

    RoundEngine.prototype.defenderTouchDown = function (pointerId, side, nowMs) {
        nowMs = this._advanceTo(nowMs);
        if (pointerId === this.DefenderPointerId || pointerId === this.PendingContactPointerId) return;
        if (this._ignored.has(pointerId)) return;
        if (side !== this.DefenderSide) { this._ignored.add(pointerId); return; }

        if (this.Phase === GamePhase.Ready || this.Phase === GamePhase.Countdown) {
            if (this.DefenderPointerId === NO_POINTER) {
                this.DefenderPointerId = pointerId;
                this.DefenderReadyHeld = true;
                this.DefenseState = DefenseState.Held;
                this._tryStartCountdown(nowMs);
            } else {
                this._ignored.add(pointerId);
            }
            return;
        }
        if (this.Phase !== GamePhase.Playing) return;

        if (this.DefenseState === DefenseState.Held) {
            if (this.DefenderPointerId === NO_POINTER) {
                this.DefenderPointerId = pointerId;
            } else {
                this._ignored.add(pointerId);
            }
        } else if (this.DefenseState === DefenseState.OpenLocked) {
            if (this.PendingContactPointerId === NO_POINTER) {
                this.PendingContactPointerId = pointerId;
            } else {
                this._ignored.add(pointerId);
            }
        } else { // OpenFree
            this.DefenderPointerId = pointerId;
            this.DefenseState = DefenseState.Held;
            this._emit(EngineEventKind.DefenseRestored, nowMs);
        }
    };

    RoundEngine.prototype._handleDefenderRelease = function (pointerId, nowMs, exitedArea) {
        nowMs = this._advanceTo(nowMs);
        if (this._ignored.has(pointerId)) {
            if (!exitedArea) this._ignored.delete(pointerId);
            return;
        }
        if (this.Phase === GamePhase.Ready || this.Phase === GamePhase.Countdown) {
            if (pointerId === this.DefenderPointerId) {
                this.DefenderPointerId = NO_POINTER;
                this.DefenderReadyHeld = false;
                this.DefenseState = DefenseState.OpenFree;
                if (exitedArea) this._ignored.add(pointerId);
                if (this.Phase === GamePhase.Countdown) this._abortCountdown(nowMs);
            }
            return;
        }
        if (this.Phase !== GamePhase.Playing) return;

        if (this.DefenseState === DefenseState.Held && pointerId === this.DefenderPointerId) {
            this.DefenderPointerId = NO_POINTER;
            this.DefenseState = DefenseState.OpenLocked;
            this.DefenseOpenedAtMs = nowMs;
            this.DefenseUnlockAtMs = nowMs + this.Settings.MinReleaseMs;
            this.PendingContactPointerId = NO_POINTER;
            this._emit(EngineEventKind.DefenseOpened, nowMs);
            if (exitedArea) this._ignored.add(pointerId);
        } else if (this.DefenseState === DefenseState.OpenLocked && pointerId === this.PendingContactPointerId) {
            this.PendingContactPointerId = NO_POINTER;
            if (exitedArea) this._ignored.add(pointerId);
        }
    };
    RoundEngine.prototype.defenderTouchUp = function (pointerId, nowMs) { this._handleDefenderRelease(pointerId, nowMs, false); };
    RoundEngine.prototype.defenderPointerExited = function (pointerId, nowMs) { this._handleDefenderRelease(pointerId, nowMs, true); };

    RoundEngine.prototype.attackerTouchDown = function (pointerId, side, nowMs) {
        nowMs = this._advanceTo(nowMs); // 防御の確定（解除カウント・復帰・期限）を先に処理する
        if (this._ignored.has(pointerId)) return;
        if (this.Phase !== GamePhase.Playing) return; // 開始前の攻撃は無効・消費なし
        if (side !== this.AttackerSide) { this._ignored.add(pointerId); return; }
        if (this.AttackerPointerId !== NO_POINTER) { this._ignored.add(pointerId); return; }

        this.AttackerPointerId = pointerId;
        if (this.AttacksRemaining <= 0) return;

        this.AttacksRemaining--;
        if (this.DefenseState === DefenseState.Held) {
            this._emit(EngineEventKind.AttackAttemptFailed, nowMs, { attacksRemaining: this.AttacksRemaining });
        } else {
            this._emit(EngineEventKind.AttackAttemptSucceeded, nowMs, { attacksRemaining: this.AttacksRemaining });
            this._finishRound(RoundWinner.Attacker, WinReason.BellRung, nowMs);
        }
    };

    RoundEngine.prototype.attackerTouchUp = function (pointerId, nowMs) {
        this._advanceTo(nowMs);
        if (this._ignored.has(pointerId)) { this._ignored.delete(pointerId); return; }
        if (pointerId === this.AttackerPointerId) this.AttackerPointerId = NO_POINTER;
    };

    RoundEngine.prototype.interrupt = function (reason, nowMs) {
        nowMs = this._advanceTo(nowMs);
        if (this.Phase !== GamePhase.Ready && this.Phase !== GamePhase.Countdown && this.Phase !== GamePhase.Playing) return;
        this.Phase = GamePhase.Interrupted;
        this.DefenderPointerId = NO_POINTER;
        this.PendingContactPointerId = NO_POINTER;
        this.AttackerPointerId = NO_POINTER;
        this.DefenderReadyHeld = false;
        this.AttackerReadyFlag = false;
        this._ignored.clear();
        this._emit(EngineEventKind.RoundInterrupted, nowMs, { interruptReason: reason });
    };

    RoundEngine.prototype._advanceTo = function (nowMs) {
        nowMs = this._clampTime(nowMs);
        for (;;) {
            if (this.Phase === GamePhase.Countdown && this.CountdownEndMs >= 0 && this.CountdownEndMs <= nowMs) {
                this._beginPlaying(this.CountdownEndMs);
                continue;
            }
            if (this.Phase === GamePhase.Playing) {
                var unlockDue = this.DefenseState === DefenseState.OpenLocked && this.DefenseUnlockAtMs >= 0 && this.DefenseUnlockAtMs <= nowMs;
                var endDue = this.RoundEndMs >= 0 && nowMs >= this.RoundEndMs;
                // 解除時間の終了が制限時間と同時なら義務達成として扱う（解除確定を期限判定より先）
                if (unlockDue && this.DefenseUnlockAtMs <= this.RoundEndMs) { this._processUnlock(this.DefenseUnlockAtMs); continue; }
                if (endDue) { this._processTimeout(this.RoundEndMs); continue; }
                if (unlockDue) { this._processUnlock(this.DefenseUnlockAtMs); continue; }
            }
            break;
        }
        return nowMs;
    };

    RoundEngine.prototype._tryStartCountdown = function (nowMs) {
        if (this.Phase !== GamePhase.Ready) return;
        if (!this.AttackerReadyFlag || !this.DefenderReadyHeld) return;
        this.Phase = GamePhase.Countdown;
        this.CountdownEndMs = nowMs + COUNTDOWN_MS;
        this._emit(EngineEventKind.CountdownStarted, nowMs);
    };
    RoundEngine.prototype._abortCountdown = function (nowMs) {
        this.Phase = GamePhase.Ready;
        this.CountdownEndMs = -1;
        this.AttackerReadyFlag = false;
        this._emit(EngineEventKind.CountdownAborted, nowMs);
    };
    RoundEngine.prototype._beginPlaying = function (atMs) {
        this.Phase = GamePhase.Playing;
        this.RoundStartMs = atMs;
        this.RoundEndMs = atMs + this.Settings.RoundDurationMs;
        if (this.DefenderReadyHeld && this.DefenderPointerId !== NO_POINTER) {
            this.DefenseState = DefenseState.Held;
        } else {
            this.DefenseState = DefenseState.OpenFree;
            this.DefenderReadyHeld = false;
            this.DefenderPointerId = NO_POINTER;
        }
        this._emit(EngineEventKind.PlayingStarted, atMs, { attacksRemaining: this.AttacksRemaining });
    };
    RoundEngine.prototype._processUnlock = function (atMs) {
        // 最低解除時間が経過した解除イベントごとに1回だけ義務を消化（二重計上なし）
        this.ObligationsCompleted++;
        this.DefenseUnlockAtMs = -1;
        this._emit(EngineEventKind.DefenseUnlockCounted, atMs, { obligationsCompleted: this.ObligationsCompleted });
        if (this.PendingContactPointerId !== NO_POINTER) {
            this.DefenderPointerId = this.PendingContactPointerId;
            this.PendingContactPointerId = NO_POINTER;
            this.DefenseState = DefenseState.Held;
            this._emit(EngineEventKind.DefenseRestored, atMs, { obligationsCompleted: this.ObligationsCompleted });
        } else {
            this.DefenseState = DefenseState.OpenFree;
        }
    };
    RoundEngine.prototype._processTimeout = function (atMs) {
        if (this.ObligationsCompleted >= this.ObligationsRequired) {
            this._finishRound(RoundWinner.Defender, WinReason.DefenseCompletedAtTimeout, atMs);
        } else {
            this._finishRound(RoundWinner.Attacker, WinReason.DefenseIncompleteAtTimeout, atMs);
        }
    };
    RoundEngine.prototype._finishRound = function (winner, reason, atMs) {
        if (this.HasWinner) return; // 二重勝利防止。結果は一度だけ確定
        this.HasWinner = true;
        this.Winner = winner;
        this.Reason = reason;
        this.Phase = GamePhase.RoundResult;
        this.DefenderPointerId = NO_POINTER;
        this.PendingContactPointerId = NO_POINTER;
        this.AttackerPointerId = NO_POINTER;
        this._emit(EngineEventKind.RoundEnded, atMs, {
            winner: winner, reason: reason,
            obligationsCompleted: this.ObligationsCompleted,
            attacksRemaining: this.AttacksRemaining
        });
    };

    // ---------------- マッチ進行 ----------------
    function MatchManager() {
        this.Mode = MatchMode.Free;
        this.Settings = DontRingSettings.DEFAULT.clone();
        this.FirstAttacker = PlayerSlot.BottomPlayer;
        this.TotalRounds = 0;
        this.CurrentRoundNumber = 1;
        this._scores = [0, 0];
        this._roundInProgress = false;
        this._roundCommitted = false;
        this.IsFinished = false;
        this.MatchWinner = null;
        this.IsDraw = false;
    }
    Object.defineProperty(MatchManager.prototype, 'IsFree', { get: function () { return this.Mode === MatchMode.Free; } });
    Object.defineProperty(MatchManager.prototype, 'CurrentAttacker', {
        get: function () { return (this.CurrentRoundNumber % 2 === 1) ? this.FirstAttacker : otherSlot(this.FirstAttacker); }
    });
    Object.defineProperty(MatchManager.prototype, 'CurrentDefender', {
        get: function () { return otherSlot(this.CurrentAttacker); }
    });
    MatchManager.prototype.scoreOf = function (slot) { return this._scores[slot === PlayerSlot.BottomPlayer ? 0 : 1]; };
    MatchManager.prototype.attackRoundsFor = function (slot) {
        if (this.TotalRounds <= 0) return 0;
        var first = Math.floor((this.TotalRounds + 1) / 2);
        return slot === this.FirstAttacker ? first : this.TotalRounds - first;
    };
    MatchManager.prototype.begin = function (mode, settings, firstAttacker, customRounds) {
        if (!settings) throw new Error('settings が必要です。');
        var errors = settings.validate();
        if (errors.length > 0) throw new Error('無効な設定: ' + errors[0]);
        this.Mode = mode;
        this.Settings = settings.clone();
        this.FirstAttacker = firstAttacker;
        if (mode === MatchMode.Free) this.TotalRounds = 0;
        else if (mode === MatchMode.FiveRounds) this.TotalRounds = 5;
        else if (mode === MatchMode.TenRounds) this.TotalRounds = 10;
        else if (mode === MatchMode.Custom) {
            if (!customRounds || customRounds < 1 || customRounds > 10)
                throw new Error('カスタムのラウンド数は1〜10で指定してください。');
            this.TotalRounds = customRounds;
        } else throw new Error('不明なモード: ' + mode);
        this._scores = [0, 0];
        this.CurrentRoundNumber = 1;
        this._roundInProgress = false;
        this._roundCommitted = false;
        this.IsFinished = false;
        this.MatchWinner = null;
        this.IsDraw = false;
    };
    MatchManager.prototype.startNextRound = function (nowMs) {
        if (this.IsFinished) throw new Error('マッチは終了しています。');
        if (this._roundInProgress && !this._roundCommitted)
            throw new Error('前ラウンドの結果が未確定です。先に commitRound を呼んでください。');
        this._roundInProgress = true;
        this._roundCommitted = false;
        var attacker = this.CurrentAttacker;
        var defender = this.CurrentDefender;
        var engine = new RoundEngine();
        engine.startRound(this.Settings, attacker, sideOf(attacker), defender, sideOf(defender), nowMs);
        return engine;
    };
    MatchManager.prototype.commitRound = function (winner) {
        if (!this._roundInProgress || this._roundCommitted)
            throw new Error('確定できるラウンドがありません（二重集計防止）。');
        var winningPlayer = winner === RoundWinner.Attacker ? this.CurrentAttacker : this.CurrentDefender;
        this._scores[winningPlayer === PlayerSlot.BottomPlayer ? 0 : 1]++;
        this._roundCommitted = true;
        if (!this.IsFree && this.CurrentRoundNumber >= this.TotalRounds) {
            this.IsFinished = true;
            var bottom = this.scoreOf(PlayerSlot.BottomPlayer);
            var top = this.scoreOf(PlayerSlot.TopPlayer);
            if (bottom === top) { this.IsDraw = true; this.MatchWinner = null; }
            else { this.MatchWinner = bottom > top ? PlayerSlot.BottomPlayer : PlayerSlot.TopPlayer; }
        } else {
            this.CurrentRoundNumber++;
        }
    };

    var api = {
        GamePhase: GamePhase, DefenseState: DefenseState, PhysicalSide: PhysicalSide,
        PlayerSlot: PlayerSlot, MatchMode: MatchMode, RoundWinner: RoundWinner,
        WinReason: WinReason, InterruptReason: InterruptReason, EngineEventKind: EngineEventKind,
        sideOf: sideOf, otherSlot: otherSlot, displayName: displayName,
        DontRingSettings: DontRingSettings, RoundEngine: RoundEngine, MatchManager: MatchManager,
        COUNTDOWN_MS: COUNTDOWN_MS, NO_POINTER: NO_POINTER
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.DontRingCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
