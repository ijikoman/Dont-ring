/*
 * DON'T RING! Web版 プレゼンター
 * Unity版 GamePresenter/InputAdapter/UIManager の移植。
 * 判定時刻は performance.now()（単調増加）をms化し、描画フレーム数には依存しない。
 * 入力は Pointer Events（iOS Safari / Android Chrome 対応）。開始位置で所有権を確定し、
 * 各側の操作指は1本のみ。防御指がパッド外へ出たら解除とし、新規接触まで再取得しない。
 */
(function () {
    'use strict';
    const C = window.DontRingCore;
    const { GamePhase, DefenseState, PhysicalSide, PlayerSlot, MatchMode, RoundWinner,
        WinReason, EngineEventKind, DontRingSettings, RoundEngine, MatchManager,
        sideOf, otherSlot, displayName } = C;

    const $ = (id) => document.getElementById(id);
    const clamp01 = (v) => Math.max(0, Math.min(1, v));
    const nowMs = () => Math.round(window.performance.now());
    // 同じ値を毎フレーム書き直すとレイアウトが無効化され、指の移動時の判定が重くなるため、変更時のみ更新する
    function setText(el, txt) { if (el && el.textContent !== txt) el.textContent = txt; }

    // ---------------- 設定保存 ----------------
    const STORE_KEY = 'dontring.settings.v1';
    const store = {
        volume: 0.9, vibration: true, cue: false,
        customSeconds: 10, customAttacks: 5, customObligations: 2, customMinRelease: 250, customRounds: 5,
        load() {
            try {
                const raw = localStorage.getItem(STORE_KEY);
                if (!raw) return;
                const d = JSON.parse(raw);
                if (typeof d.volume === 'number') this.volume = clamp01(d.volume);
                if (typeof d.vibration === 'boolean') this.vibration = d.vibration;
                if (typeof d.cue === 'boolean') this.cue = d.cue;
                if (Number.isFinite(d.customSeconds)) this.customSeconds = d.customSeconds;
                if (Number.isFinite(d.customAttacks)) this.customAttacks = d.customAttacks;
                if (Number.isFinite(d.customObligations)) this.customObligations = d.customObligations;
                if (Number.isFinite(d.customMinRelease)) this.customMinRelease = d.customMinRelease;
                if (Number.isFinite(d.customRounds)) this.customRounds = d.customRounds;
            } catch (e) { /* 保存データが読めなくても続行 */ }
        },
        save() {
            try {
                localStorage.setItem(STORE_KEY, JSON.stringify({
                    volume: this.volume, vibration: this.vibration, cue: this.cue,
                    customSeconds: this.customSeconds, customAttacks: this.customAttacks,
                    customObligations: this.customObligations, customMinRelease: this.customMinRelease,
                    customRounds: this.customRounds
                }));
            } catch (e) { /* 無視 */ }
        },
        customSettings() {
            return DontRingSettings.fromSeconds(this.customSeconds, this.customAttacks,
                this.customObligations, this.customMinRelease);
        }
    };
    store.load();

    const audio = new window.DontRingAudio();
    audio.setVolume(store.volume);
    function vibrate(ms) { if (store.vibration) window.DontRingVibrate(ms); }
    function clickSound() { audio.unlock(); audio.play('click', 0.7); }

    // 最初のジェスチャでAudioContextを解放する（iOS Safari対策）。
    // iOSではpointerdownだけでは解放されない場合があるため、touchend/clickでも試みる。
    document.addEventListener('pointerdown', () => audio.unlock(), { capture: true });
    document.addEventListener('touchstart', () => audio.unlock(), { capture: true, passive: true });
    document.addEventListener('touchend', () => audio.unlock(), { capture: true, passive: true });
    document.addEventListener('click', () => audio.unlock(), { capture: true });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) audio.resumeIfNeeded(); });
    window.__dontringAudio = audio; // 動作確認用（音声状態の診断に使用）

    // ---------------- 画面参照 ----------------
    const screens = {
        home: $('screen-home'), howto: $('screen-howto'), settings: $('screen-settings'),
        custom: $('screen-custom'), battle: $('screen-battle')
    };
    const battleEl = screens.battle;
    const centerBand = $('center-band');

    function halfRefs(rootEl) {
        const q = (sel) => rootEl.querySelector(sel);
        return {
            root: rootEl, side: rootEl.getAttribute('data-side'),
            instruction: q('.js-instruction'), readyBtn: q('.js-ready'),
            bellZone: q('.js-bell-zone'), bell: q('.js-bell'), bellRing: q('.bell-ring'),
            attackCount: q('.js-attack-count'),
            defenseZone: q('.js-defense-zone'), defensePad: q('.js-defense-pad'),
            shieldClosed: q('.js-shield-closed'), shieldOpen: q('.js-shield-open'),
            padState: q('.js-pad-state'), padCount: q('.js-pad-count'),
            progressFill: q('.js-pad-progress-fill'),
            roleLabel: q('.js-role-label')
        };
    }
    const halfBottom = halfRefs($('half-bottom'));
    const halfTop = halfRefs($('half-top'));
    const halves = { Bottom: halfBottom, Top: halfTop };

    const hud = {
        scoreBottom: document.querySelector('.js-score-bottom'),
        timerBottom: document.querySelector('.js-timer-bottom'),
        roundBottom: document.querySelector('.js-round-bottom'),
        scoreTop: document.querySelector('.js-score-top'),
        timerTop: document.querySelector('.js-timer-top'),
        roundTop: document.querySelector('.js-round-top'),
        countdownBottom: document.querySelector('.js-countdown-bottom'),
        countdownTop: document.querySelector('.js-countdown-top')
    };
    const overlays = {
        result: $('overlay-result'), match: $('overlay-match'), interrupt: $('overlay-interrupt')
    };

    function showScreen(name) {
        for (const k of Object.keys(screens)) screens[k].classList.toggle('hidden', k !== name);
        window.scrollTo(0, 0);
    }
    function hideOverlays() { for (const k of Object.keys(overlays)) overlays[k].classList.add('hidden'); }
    const isBattleVisible = () => !screens.battle.classList.contains('hidden');

    // ---------------- 状態 ----------------
    let manager = null;
    let engine = null;
    let committed = false;
    let pendingResultAt = -1;
    let resultShown = false;
    let lastCountdownSec = -1;
    let lastPhase = null;
    let lastMode = MatchMode.Free;
    let lastSettings = DontRingSettings.DEFAULT.clone();
    let lastCustomRounds = 0;
    let lastWinner = null, lastReason = null, lastObligations = 0, lastAttacksRemaining = 0;
    const tracked = new Map(); // pointerId -> {kind:'attack'|'defense'|'ready'|'none', side}

    const isInputPhase = (p) => p === GamePhase.Ready || p === GamePhase.Countdown || p === GamePhase.Playing;

    // ---------------- 設定画面 ----------------
    const volSlider = $('vol-slider'), volValue = $('vol-value');
    function refreshSettingsUi() {
        volSlider.value = String(Math.round(store.volume * 100));
        volValue.textContent = Math.round(store.volume * 100) + '%';
        $('vibration-state').textContent = store.vibration ? '振動：オン' : '振動：オフ';
        $('cue-state').textContent = store.cue ? '合図音：オン' : '合図音：オフ（初期設定）';
    }
    volSlider.addEventListener('input', () => {
        store.volume = clamp01(Number(volSlider.value) / 100);
        store.save();
        audio.setVolume(store.volume);
        volValue.textContent = Math.round(store.volume * 100) + '%';
    });
    $('btn-vibration').addEventListener('click', () => {
        clickSound();
        store.vibration = !store.vibration; store.save(); refreshSettingsUi();
        if (store.vibration) vibrate(40);
    });
    $('btn-cue').addEventListener('click', () => {
        clickSound();
        store.cue = !store.cue; store.save(); refreshSettingsUi();
        if (store.cue) audio.play('cue');
    });
    $('btn-settings-back').addEventListener('click', () => { clickSound(); showScreen('home'); });
    $('btn-sound-test').addEventListener('click', () => {
        audio.unlock();
        audio.play('bell');
        vibrate(60);
        setTimeout(() => audio.play('dull'), 900);
    });

    // ---------------- カスタム画面 ----------------
    const STEP_DEFS = {
        seconds:    { min: 5,   max: 30,  step: 1,  unit: ' 秒', get: () => store.customSeconds,    set: v => { store.customSeconds = v; } },
        attacks:    { min: 1,   max: 20,  step: 1,  unit: ' 回', get: () => store.customAttacks,    set: v => { store.customAttacks = v; } },
        obligations:{ min: 1,   max: 5,   step: 1,  unit: ' 回', get: () => store.customObligations,set: v => { store.customObligations = v; } },
        minRelease: { min: 150, max: 500, step: 50, unit: ' ms', get: () => store.customMinRelease, set: v => { store.customMinRelease = v; } },
        rounds:     { min: 1,   max: 10,  step: 1,  unit: ' 回', get: () => store.customRounds,     set: v => { store.customRounds = v; } }
    };
    const customErrorEl = $('custom-error');
    function renderSteppers() {
        document.querySelectorAll('.stepper-row').forEach(row => {
            const key = row.getAttribute('data-setting');
            const def = STEP_DEFS[key];
            row.querySelector('.js-value').textContent = def.get() + def.unit;
        });
    }
    function validateCustom() {
        const r = DontRingSettings.tryCreate(store.customSeconds * 1000, store.customAttacks,
            store.customObligations, store.customMinRelease);
        if (!r.ok) { customErrorEl.textContent = r.error; customErrorEl.classList.remove('hidden'); return false; }
        customErrorEl.textContent = ''; customErrorEl.classList.add('hidden');
        return true;
    }
    document.querySelectorAll('.stepper-row').forEach(row => {
        const key = row.getAttribute('data-setting');
        const def = STEP_DEFS[key];
        row.querySelector('.js-minus').addEventListener('click', () => {
            clickSound();
            def.set(Math.max(def.min, Math.min(def.max, def.get() - def.step)));
            store.save(); renderSteppers(); validateCustom();
        });
        row.querySelector('.js-plus').addEventListener('click', () => {
            clickSound();
            def.set(Math.max(def.min, Math.min(def.max, def.get() + def.step)));
            store.save(); renderSteppers(); validateCustom();
        });
    });
    $('btn-custom-start').addEventListener('click', () => {
        clickSound();
        if (!validateCustom()) return;
        store.save();
        startMatch(MatchMode.Custom, store.customSettings(), store.customRounds);
    });
    $('btn-custom-back').addEventListener('click', () => { clickSound(); showScreen('home'); });

    // ---------------- メニュー ----------------
    function bindMenu(id, fn) { $(id).addEventListener('click', () => { clickSound(); fn(); }); }
    bindMenu('btn-free', () => startMatch(MatchMode.Free, DontRingSettings.DEFAULT.clone(), 0));
    bindMenu('btn-five', () => startMatch(MatchMode.FiveRounds, DontRingSettings.DEFAULT.clone(), 0));
    bindMenu('btn-ten', () => startMatch(MatchMode.TenRounds, DontRingSettings.DEFAULT.clone(), 0));
    bindMenu('btn-custom-menu', () => { renderSteppers(); validateCustom(); showScreen('custom'); });
    bindMenu('btn-howto-menu', () => showScreen('howto'));
    bindMenu('btn-settings-menu', () => { refreshSettingsUi(); showScreen('settings'); });
    $('btn-howto-back').addEventListener('click', () => { clickSound(); showScreen('home'); });

    $('btn-next-round').addEventListener('click', () => { clickSound(); overlays.result.classList.add('hidden'); startRoundFromManager(); });
    $('btn-rematch').addEventListener('click', () => { clickSound(); overlays.match.classList.add('hidden'); startMatch(lastMode, lastSettings.clone(), lastCustomRounds); });
    $('btn-result-home').addEventListener('click', () => { clickSound(); goHome(); });
    $('btn-match-home').addEventListener('click', () => { clickSound(); goHome(); });
    $('btn-resume').addEventListener('click', () => { clickSound(); resumeAfterInterrupt(); });
    $('btn-interrupt-home').addEventListener('click', () => { clickSound(); goHome(); });

    // READYボタン（クリックでも発火。ポインタ分類経路と二重でもラッチ式で安全）
    [halfBottom, halfTop].forEach(h => {
        h.readyBtn.addEventListener('click', () => {
            audio.unlock();
            if (engine && isInputPhase(engine.Phase)) { engine.attackerReady(nowMs()); drainAndHandle(); }
        });
    });

    // ---------------- 進行 ----------------
    function startMatch(mode, settings, customRounds) {
        lastMode = mode;
        lastSettings = settings.clone();
        lastCustomRounds = customRounds || 0;
        manager = new MatchManager();
        const firstAttacker = Math.random() < 0.5 ? PlayerSlot.BottomPlayer : PlayerSlot.TopPlayer;
        manager.begin(mode, settings, firstAttacker, customRounds);
        startRoundFromManager();
    }

    function startRoundFromManager() {
        engine = manager.startNextRound(nowMs());
        committed = false;
        pendingResultAt = -1;
        resultShown = false;
        lastCountdownSec = -1;
        tracked.clear();
        showScreen('battle');
        hideOverlays();
        applyRoles(engine.AttackerSide);
        setBellPressed(PhysicalSide.Bottom, false);
        setBellPressed(PhysicalSide.Top, false);
        centerBand.classList.remove('countdown-mode');
        hud.countdownBottom.textContent = '';
        hud.countdownTop.textContent = '';
        refreshBattle(nowMs());
        refreshRects();
    }

    function goHome() {
        engine = null; manager = null;
        committed = false; pendingResultAt = -1; resultShown = false;
        tracked.clear();
        hideOverlays();
        showScreen('home');
    }

    function resumeAfterInterrupt() {
        if (!engine || engine.Phase !== GamePhase.Interrupted) return;
        engine.restartSameRound(nowMs());
        engine.drainEvents();
        tracked.clear();
        overlays.interrupt.classList.add('hidden');
        applyRoles(engine.AttackerSide);
        setBellPressed(PhysicalSide.Bottom, false);
        setBellPressed(PhysicalSide.Top, false);
        refreshBattle(nowMs());
    }

    function interruptNow(reason) {
        if (!engine || !isInputPhase(engine.Phase)) return;
        engine.interrupt(reason, nowMs());
        tracked.clear();
        setBellPressed(PhysicalSide.Bottom, false);
        setBellPressed(PhysicalSide.Top, false);
        clearPadPressed();
        drainAndHandle();
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden) interruptNow('Backgrounded'); });
    window.addEventListener('blur', () => interruptNow('FocusLost'));

    function applyRoles(attackerSide) {
        [halfBottom, halfTop].forEach(h => {
            const isAtk = h.side === attackerSide;
            h.bellZone.classList.toggle('hidden', !isAtk);
            h.defenseZone.classList.toggle('hidden', isAtk);
            h.roleLabel.textContent = isAtk ? '攻撃側：ベルを押せ！' : '防御側：押し続けて守れ！';
            if (!isAtk) h.readyBtn.classList.add('hidden');
            h.bell.classList.remove('pressed', 'defense-open');
            h.defensePad.classList.remove('pressed');
        });
    }

    function setBellPressed(side, on) { halves[side].bell.classList.toggle('pressed', on); }
    function clearPadPressed() {
        halfBottom.defensePad.classList.remove('pressed');
        halfTop.defensePad.classList.remove('pressed');
    }
    function flashSuccess(side) {
        const ring = halves[side].bellRing;
        ring.classList.remove('flash');
        void ring.getBoundingClientRect().width;
        ring.classList.add('flash');
    }

    // ---------------- 入力分類・追跡 ----------------
    // 矩形キャッシュ: pointermove毎にgetBoundingClientRectを呼ぶと強制リフローが走り反応が鈍るため、
    // フレーム毎にまとめて読み直した矩形で判定する。
    let rectCache = null;
    function readRect(el) {
        if (!el || el.classList.contains('hidden')) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    }
    function halfRects(h) {
        return {
            ready: readRect(h.readyBtn), bellZone: readRect(h.bellZone),
            defenseZone: readRect(h.defenseZone), defensePad: readRect(h.defensePad)
        };
    }
    function refreshRects() {
        rectCache = { battle: readRect(battleEl), Bottom: halfRects(halfBottom), Top: halfRects(halfTop) };
    }
    function insideRect(rect, x, y) {
        return !!rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    }
    function classify(x, y) {
        if (!rectCache) refreshRects();
        const rect = rectCache.battle;
        const ny = rect && rect.height > 0 ? (y - rect.top) / rect.height : 0.5;
        // Web座標は上が原点（clientY小さい=画面上）。Unity版の「下原点」と逆になるため注意。
        if (ny > 0.40 && ny < 0.60) return { kind: 'none', side: ny < 0.5 ? PhysicalSide.Top : PhysicalSide.Bottom, dead: true };
        const side = ny < 0.5 ? PhysicalSide.Top : PhysicalSide.Bottom;
        const hr = rectCache[side];
        if (!engine || !isInputPhase(engine.Phase)) return { kind: 'none', side };
        if (side === engine.AttackerSide) {
            if (engine.Phase === GamePhase.Ready && insideRect(hr.ready, x, y)) return { kind: 'ready', side };
            if (insideRect(hr.bellZone, x, y)) return { kind: 'attack', side };
        } else {
            // 防御の当たり判定はパッド画像だけでなくゾーン全体にする（縁を押しても反応するように）
            if (insideRect(hr.defenseZone, x, y)) return { kind: 'defense', side };
        }
        return { kind: 'none', side };
    }
    window.addEventListener('resize', () => { rectCache = null; });
    window.addEventListener('orientationchange', () => { rectCache = null; });

    battleEl.addEventListener('pointerdown', (e) => {
        audio.unlock();
        if (!engine || !isInputPhase(engine.Phase)) return;
        if (tracked.has(e.pointerId)) return;
        const c = classify(e.clientX, e.clientY);
        tracked.set(e.pointerId, c);
        if (c.kind === 'attack') {
            setBellPressed(c.side, true);
            engine.attackerTouchDown(e.pointerId, c.side, nowMs());
        } else if (c.kind === 'defense') {
            halves[c.side].defensePad.classList.add('pressed');
            engine.defenderTouchDown(e.pointerId, c.side, nowMs());
        } else if (c.kind === 'ready') {
            engine.attackerReady(nowMs());
        }
        if (c.kind !== 'none') e.preventDefault();
        drainAndHandle();
        if (c.kind === 'defense') refreshHalf(halves[c.side], nowMs()); // 次フレームを待たず即時描画
    });

    battleEl.addEventListener('pointermove', (e) => {
        const t = tracked.get(e.pointerId);
        if (!t || t.kind !== 'defense' || !engine) return;
        if (!rectCache) refreshRects();
        if (!insideRect(rectCache[t.side].defenseZone, e.clientX, e.clientY)) {
            halves[t.side].defensePad.classList.remove('pressed');
            engine.defenderPointerExited(e.pointerId, nowMs());
            t.kind = 'none'; // 新規接触まで再取得しない
            drainAndHandle();
            refreshHalf(halves[t.side], nowMs());
        }
    });

    battleEl.addEventListener('pointerup', (e) => {
        const t = tracked.get(e.pointerId);
        tracked.delete(e.pointerId);
        if (!t || !engine) return;
        if (t.kind === 'attack') {
            setBellPressed(t.side, false);
            engine.attackerTouchUp(e.pointerId, nowMs());
        } else if (t.kind === 'defense') {
            halves[t.side].defensePad.classList.remove('pressed');
            engine.defenderTouchUp(e.pointerId, nowMs());
        }
        drainAndHandle();
        if (t.kind === 'defense') refreshHalf(halves[t.side], nowMs());
    });

    battleEl.addEventListener('pointercancel', (e) => {
        tracked.delete(e.pointerId);
        if (!engine) return;
        if (isInputPhase(engine.Phase)) {
            tracked.clear();
            setBellPressed(PhysicalSide.Bottom, false);
            setBellPressed(PhysicalSide.Top, false);
            clearPadPressed();
            engine.interrupt('TouchCanceled', nowMs());
            drainAndHandle();
        }
    });

    // iOS Safari: スクロール/ピンチズーム/長押しメニューを止める（対戦画面内のみ）
    battleEl.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
    battleEl.addEventListener('touchend', (e) => e.preventDefault(), { passive: false });
    battleEl.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener('gesturestart', (e) => { if (isBattleVisible()) e.preventDefault(); });

    // ---------------- エンジンイベント処理 ----------------
    function drainAndHandle() {
        if (!engine) return;
        const evs = engine.drainEvents();
        for (const ev of evs) handleEvent(ev);
    }

    function handleEvent(ev) {
        switch (ev.kind) {
            case EngineEventKind.AttackAttemptFailed:
                audio.play('dull'); vibrate(28);
                break;
            case EngineEventKind.AttackAttemptSucceeded:
                audio.play('bell'); vibrate(75);
                flashSuccess(engine.AttackerSide);
                setBellPressed(engine.AttackerSide, false);
                break;
            case EngineEventKind.DefenseOpened:
                if (store.cue) { audio.play('cue', 0.8); vibrate(18); }
                break;
            case EngineEventKind.AttackerReadyChanged:
                audio.play('click', 0.8);
                break;
            case EngineEventKind.CountdownStarted:
                lastCountdownSec = -1;
                audio.play('beepLow');
                break;
            case EngineEventKind.CountdownAborted:
                hud.countdownBottom.textContent = '';
                hud.countdownTop.textContent = '';
                audio.play('dull', 0.6);
                break;
            case EngineEventKind.PlayingStarted:
                hud.countdownBottom.textContent = '';
                hud.countdownTop.textContent = '';
                audio.play('beepHigh');
                break;
            case EngineEventKind.RoundEnded:
                lastWinner = ev.winner; lastReason = ev.reason;
                lastObligations = ev.obligationsCompleted;
                lastAttacksRemaining = ev.attacksRemaining;
                commitRoundOnce(ev.winner);
                if (ev.reason === WinReason.DefenseCompletedAtTimeout) audio.play('win');
                else if (ev.reason === WinReason.DefenseIncompleteAtTimeout) audio.play('lose');
                vibrate(ev.winner === RoundWinner.Attacker ? 90 : 45);
                setBellPressed(PhysicalSide.Bottom, false);
                setBellPressed(PhysicalSide.Top, false);
                clearPadPressed();
                pendingResultAt = ev.timeMs + 1100;
                resultShown = false;
                break;
            case EngineEventKind.RoundInterrupted:
                hud.countdownBottom.textContent = '';
                hud.countdownTop.textContent = '';
                overlays.interrupt.classList.remove('hidden');
                setBellPressed(PhysicalSide.Bottom, false);
                setBellPressed(PhysicalSide.Top, false);
                clearPadPressed();
                break;
        }
    }

    function commitRoundOnce(winner) {
        if (!manager || committed) return;
        committed = true;
        manager.commitRound(winner);
    }

    function showResultPanel() {
        if (!manager || !engine) return;
        const scoreLine = '下 ' + manager.scoreOf(PlayerSlot.BottomPlayer) + ' - ' +
            manager.scoreOf(PlayerSlot.TopPlayer) + ' 上';
        if (manager.IsFinished) {
            let title;
            if (manager.IsDraw) title = '引き分け！';
            else if (manager.MatchWinner) title = displayName(manager.MatchWinner) + 'の勝ち！';
            else title = '対戦終了';
            $('match-title-bottom').textContent = title;
            $('match-title-top').textContent = title;
            $('match-detail-bottom').textContent = scoreLine;
            $('match-detail-top').textContent = scoreLine;
            overlays.match.classList.remove('hidden');
            audio.play('win');
            return;
        }
        const winnerPlayer = lastWinner === RoundWinner.Attacker
            ? displayName(engine.AttackerPlayer) : displayName(engine.DefenderPlayer);
        let title, detail;
        if (lastReason === WinReason.BellRung) {
            title = 'チン！攻撃側の勝ち';
            detail = winnerPlayer + ' がベルを鳴らしました！\n解除 ' + lastObligations + ' / ' +
                engine.ObligationsRequired + ' 回\n' + scoreLine;
        } else if (lastReason === WinReason.DefenseCompletedAtTimeout) {
            title = '時間切れ！防御側の勝ち';
            detail = winnerPlayer + ' が' + engine.ObligationsRequired + '回の解除を達成しました！\n' + scoreLine;
        } else {
            title = '解除不足！攻撃側の反則勝ち';
            detail = displayName(engine.DefenderPlayer) + '（防御側）の解除が ' + lastObligations + ' / ' +
                engine.ObligationsRequired + ' 回で足りませんでした\n' + scoreLine;
        }
        $('result-title').textContent = title;
        $('result-detail').textContent = detail;
        overlays.result.classList.remove('hidden');
    }

    // ---------------- 表示更新 ----------------
    function attackerInstruction() {
        switch (engine.Phase) {
            case GamePhase.Ready: return engine.AttackerReadyFlag ? '準備OK！防御側を待っています' : 'READYボタンをタップ！';
            case GamePhase.Countdown: return '構えて…ベルはまだ鳴らせません';
            case GamePhase.Playing: return engine.IsDefenseOpen ? '今だ！ベルを押せ！' : '隙を狙え…（開いたら押せ）';
            default: return '';
        }
    }
    function defenderInstruction() {
        switch (engine.Phase) {
            case GamePhase.Ready: return engine.DefenderReadyHeld ? 'そのまま押さえて…' : 'ボタンを押さえ続けて！';
            case GamePhase.Countdown: return '離すな！';
            case GamePhase.Playing:
                if (engine.DefenseState === DefenseState.Held) return '守り中…離すな';
                if (engine.DefenseState === DefenseState.OpenLocked) return '開いている…！';
                return '開いている！すぐ押せ！';
            default: return '';
        }
    }

    function refreshHalf(h, now) {
        const isAtk = h.side === engine.AttackerSide;
        if (isAtk) {
            setText(h.attackCount, '残り攻撃 ' + engine.AttacksRemaining + ' 回');
            h.bell.classList.toggle('defense-open', engine.IsDefenseOpen);
            h.readyBtn.classList.toggle('hidden', engine.Phase !== GamePhase.Ready);
            h.readyBtn.classList.toggle('is-ready', engine.AttackerReadyFlag);
            setText(h.instruction, attackerInstruction());
        } else {
            const st = engine.DefenseState;
            const held = st === DefenseState.Held;
            h.defensePad.classList.toggle('held', held);
            h.defensePad.classList.toggle('open', !held);
            h.defensePad.classList.toggle('locked', st === DefenseState.OpenLocked);
            // 最低解除時間内でも再押下は受け付けている（復帰は解除時刻）ことを見た目で示す
            const pending = st === DefenseState.OpenLocked && engine.PendingContactPointerId !== -1;
            h.defensePad.classList.toggle('pending', pending);
            h.shieldClosed.classList.toggle('hidden', !held);
            h.shieldOpen.classList.toggle('hidden', held);

            let label = null, override = false;
            if (engine.Phase === GamePhase.Ready) { label = engine.DefenderReadyHeld ? '準備OK！' : '押さえて！'; override = true; }
            else if (engine.Phase === GamePhase.Countdown) { label = '離すな！'; override = true; }
            if (label === null) label = pending ? 'そのまま押さえて…' : (held ? '守り中' : '開いている！');
            if (pending) override = true;
            setText(h.padState, label);
            h.padState.classList.toggle('cue', override);
            setText(h.padCount, '解除 ' + engine.ObligationsCompleted + ' / ' + engine.ObligationsRequired);

            let prog = 0;
            if (st === DefenseState.OpenLocked) {
                const total = engine.Settings.MinReleaseMs;
                prog = total > 0 ? clamp01(1 - (engine.DefenseUnlockAtMs - now) / total) : 1;
            }
            const pct = String(Math.round(prog * 100));
            if (h.progressFill.dataset.pct !== pct) {
                h.progressFill.dataset.pct = pct;
                h.progressFill.style.transform = 'scaleX(' + prog.toFixed(3) + ')';
            }
            setText(h.instruction, defenderInstruction());
        }
    }

    function refreshBattle(now) {
        if (!engine || !manager) return;
        if (!isInputPhase(engine.Phase) && engine.Phase !== GamePhase.RoundResult) return;

        let timerText;
        if (engine.Phase === GamePhase.Playing) timerText = (engine.timeRemainingMs(now) / 1000).toFixed(1);
        else timerText = engine.Settings.RoundSeconds.toFixed(1);

        const scoreText = '下 ' + manager.scoreOf(PlayerSlot.BottomPlayer) + ' - ' +
            manager.scoreOf(PlayerSlot.TopPlayer) + ' 上';
        let roundText;
        if (manager.IsFree) roundText = 'フリー対戦';
        else {
            roundText = '第' + manager.CurrentRoundNumber + 'ラウンド / 全' + manager.TotalRounds + 'ラウンド';
            if (manager.TotalRounds === 5 && manager.CurrentRoundNumber === 1) {
                const first = manager.FirstAttacker === PlayerSlot.BottomPlayer ? '下' : '上';
                roundText += '（先攻：' + first + ' 攻撃3回）';
            }
        }
        setText(hud.timerBottom, timerText);
        setText(hud.timerTop, timerText);
        setText(hud.scoreBottom, scoreText);
        setText(hud.scoreTop, scoreText);
        setText(hud.roundBottom, roundText);
        setText(hud.roundTop, roundText);

        refreshHalf(halfBottom, now);
        refreshHalf(halfTop, now);

        const isCountdown = engine.Phase === GamePhase.Countdown;
        centerBand.classList.toggle('countdown-mode', isCountdown);
        if (isCountdown) {
            const remain = engine.countdownRemainingMs(now);
            const sec = remain <= 0 ? 0 : Math.ceil(remain / 1000);
            const txt = sec > 0 ? String(sec) : '';
            setText(hud.countdownBottom, txt);
            setText(hud.countdownTop, txt);
            if (sec >= 1 && sec !== lastCountdownSec) {
                lastCountdownSec = sec;
                audio.play('beepLow', 0.85);
            }
        }
    }

    // ---------------- メインループ ----------------
    function frame() {
        requestAnimationFrame(frame);
        if (!isBattleVisible()) return;
        const now = nowMs();
        if (engine && isInputPhase(engine.Phase)) engine.tick(now);
        drainAndHandle();
        refreshBattle(now);
        // 矩形はフェーズ遷移時（READYボタンの表示切替でレイアウトが変わる）だけ読み直す。
        // 毎フレーム読むと強制リフローでフレームが重くなり体感遅延の原因になるため。
        const ph = engine ? engine.Phase : null;
        if (ph !== lastPhase) { lastPhase = ph; refreshRects(); }
        if (!resultShown && pendingResultAt >= 0 && now >= pendingResultAt &&
            engine && engine.Phase === GamePhase.RoundResult) {
            resultShown = true;
            pendingResultAt = -1;
            showResultPanel();
        }
    }

    // ---------------- 初期化 ----------------
    refreshSettingsUi();
    renderSteppers();
    validateCustom();
    showScreen('home');
    requestAnimationFrame(frame);
})();
