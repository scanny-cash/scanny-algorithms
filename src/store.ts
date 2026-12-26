import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Signal, Decision } from "./types.js";
import type { JevJudgment } from "./picker/policy.js";

export interface PaperPosition {
  id: number;
  call_id: number;
  mint: string;
  entry_price_usd: number;
  entry_sol: number;
  remaining_fraction: number;
  peak_multiple: number;
  realized_sol: number;
  entry_at: string;
  status: "open" | "closed";
  rung_2x: number;
  rung_4x: number;
}

export interface HumanDecision {
  callId: number;
  action: "BUY" | "SKIP";
  decidedAt: string;
  rationale: string | null;
  recordedAt: string;
}

export interface ExitFeatures {
  multiple_now: number;
  peak_so_far: number;
  drawdown_from_peak: number;
  liquidity_change: number;
  age_minutes: number;
  return_5m: number | null;
}

export interface DeskPaperTrade {
  call_id: number;
  mint: string;
  state: "waiting" | "open" | "closed" | "expired";
  requested_at: string;
  updated_at: string;
  entry_price_usd: number | null;
  value_usd: number | null;
  peak_usd: number | null;
  stop_usd: number | null;
  exit_reason: string | null;
}

export interface ReviewItem {
  callId: number;
  signal: Signal;
  picker: Decision | null;
  model: unknown;
  receivedAt: string;
  humanAction: "BUY" | "SKIP" | null;
  humanRationale: string | null;
  humanDecidedAt: string | null;
  revisionCount: number;
  paperStatus: "open" | "closed" | null;
  liveTrade: LiveTrade | null;
  deskPaper: DeskPaperTrade | null;
}

export interface LiveTrade {
  callId: number;
  mint: string;
  state: "buying" | "open" | "selling" | "closed" | "failed" | "uncertain";
  entryLamports: string;
  tokenAmount: string | null;
  buySignature: string | null;
  sellSignature: string | null;
  buyExpiryBlockHeight: number | null;
  sellExpiryBlockHeight: number | null;
  currentValueLamports: string | null;
  peakValueLamports: string | null;
  stopValueLamports: string | null;
  exitReason: string | null;
  error: string | null;
  updatedAt: string;
  realizedLamports: string | null;
}

export class Store {
  readonly db: DatabaseSync;
  constructor(path: string, private readonly paperAlerts = false) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS signals (
        call_id INTEGER PRIMARY KEY, signature TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'received',
        decision_json TEXT, model_json TEXT, error TEXT, received_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jev_cache (
        call_id INTEGER PRIMARY KEY, judgment_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS paper_positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, call_id INTEGER NOT NULL UNIQUE,
        mint TEXT NOT NULL, entry_price_usd REAL NOT NULL,
        entry_sol REAL NOT NULL, remaining_fraction REAL NOT NULL,
        peak_multiple REAL NOT NULL, realized_sol REAL NOT NULL,
        entry_at TEXT NOT NULL, status TEXT NOT NULL,
        rung_2x INTEGER NOT NULL DEFAULT 0, rung_4x INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS paper_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, position_id INTEGER NOT NULL,
        at TEXT NOT NULL, kind TEXT NOT NULL, multiple REAL NOT NULL,
        fraction REAL NOT NULL, proceeds_sol REAL NOT NULL, pnl_sol REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS paper_quotes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, position_id INTEGER NOT NULL,
        captured_at TEXT NOT NULL, price_usd REAL NOT NULL,
        liquidity_usd REAL NOT NULL, multiple_now REAL NOT NULL,
        peak_so_far REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS paper_quotes_position_time_idx ON paper_quotes(position_id,captured_at);
      CREATE TABLE IF NOT EXISTS paper_exit_scores (
        quote_id INTEGER PRIMARY KEY, position_id INTEGER NOT NULL,
        recommendation TEXT NOT NULL, probability REAL NOT NULL,
        model_version TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS telegram_deliveries (
        call_id INTEGER PRIMARY KEY, mint TEXT NOT NULL, chat_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'prepared', attempted_at TEXT, sent_at TEXT
      );
      CREATE TABLE IF NOT EXISTS control (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS human_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, call_id INTEGER NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('BUY','SKIP')),
        decided_at TEXT NOT NULL, rationale TEXT, recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS human_decisions_call_idx ON human_decisions(call_id, recorded_at);
      CREATE TABLE IF NOT EXISTS review_challenges (
        nonce TEXT PRIMARY KEY, wallet_address TEXT NOT NULL, message TEXT NOT NULL,
        origin TEXT NOT NULL, expires_at TEXT NOT NULL, consumed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS review_challenges_expires_idx ON review_challenges(expires_at);
      CREATE TABLE IF NOT EXISTS review_sessions (
        id TEXT PRIMARY KEY, wallet_address TEXT NOT NULL, expires_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS review_sessions_expires_idx ON review_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS desk_paper (
        call_id INTEGER PRIMARY KEY, mint TEXT NOT NULL, state TEXT NOT NULL,
        requested_at TEXT NOT NULL, updated_at TEXT NOT NULL, entry_price_usd REAL,
        value_usd REAL, peak_usd REAL, stop_usd REAL, exit_reason TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS desk_paper_active ON desk_paper(mint) WHERE state IN ('waiting','open');
      CREATE TABLE IF NOT EXISTS live_trades (
        call_id INTEGER PRIMARY KEY, mint TEXT NOT NULL, state TEXT NOT NULL,
        entry_lamports TEXT NOT NULL, token_amount TEXT,
        buy_signature TEXT, sell_signature TEXT, buy_expiry_block_height INTEGER,
        sell_expiry_block_height INTEGER, current_value_lamports TEXT,
        peak_value_lamports TEXT, stop_value_lamports TEXT, exit_reason TEXT,
        error TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS live_attempts (
        signature TEXT PRIMARY KEY, call_id INTEGER NOT NULL, side TEXT NOT NULL, wallet TEXT NOT NULL,
        blockhash TEXT NOT NULL, route TEXT NOT NULL, submitted_at TEXT NOT NULL,
        settled_at TEXT, sol_delta TEXT, token_delta TEXT, fee_lamports TEXT, pnl_lamports TEXT
      );
      CREATE INDEX IF NOT EXISTS live_receipts_time ON live_attempts(settled_at);
      CREATE INDEX IF NOT EXISTS live_receipts_call ON live_attempts(call_id, side);
      CREATE TABLE IF NOT EXISTS trade_alerts (
        event_key TEXT PRIMARY KEY, content TEXT NOT NULL, retry_at TEXT NOT NULL, sent_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS live_one_active_mint ON live_trades(mint)
        WHERE state IN ('buying','open','selling','uncertain');
      CREATE UNIQUE INDEX IF NOT EXISTS paper_one_open_mint ON paper_positions(mint) WHERE status='open';
    `);
  }

  private mapLiveTrade(row: Record<string, string | number | null>): LiveTrade {
    return { callId: Number(row.call_id), mint: String(row.mint), state: row.state as LiveTrade["state"],
      entryLamports: String(row.entry_lamports), tokenAmount: row.token_amount as string | null,
      buySignature: row.buy_signature as string | null, sellSignature: row.sell_signature as string | null,
      buyExpiryBlockHeight: row.buy_expiry_block_height === null ? null : Number(row.buy_expiry_block_height),
      sellExpiryBlockHeight: row.sell_expiry_block_height === null ? null : Number(row.sell_expiry_block_height),
      currentValueLamports: row.current_value_lamports as string | null,
      peakValueLamports: row.peak_value_lamports as string | null,
      stopValueLamports: row.stop_value_lamports as string | null,
      exitReason: row.exit_reason as string | null, error: row.error as string | null,
      realizedLamports: row.state === "closed" ? this.livePnl(Number(row.call_id)) : null,
      updatedAt: String(row.updated_at) };
  }

  liveTrade(callId: number): LiveTrade | null {
    const row = this.db.prepare("SELECT * FROM live_trades WHERE call_id=?").get(callId) as
      Record<string, string | number | null> | undefined;
    return row ? this.mapLiveTrade(row) : null;
  }

  activeLiveTrades(): LiveTrade[] {
    return (this.db.prepare("SELECT * FROM live_trades WHERE state IN ('open','buying','selling','uncertain')")
      .all() as Record<string, string | number | null>[]).map((row) => this.mapLiveTrade(row));
  }

  claimLiveBuy(callId: number, mint: string, entryLamports: string, now = new Date()): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO live_trades(call_id,mint,state,entry_lamports,updated_at)
      VALUES (?,?,'buying',?,?)`).run(callId, mint, entryLamports, now.toISOString()).changes === 1;
  }

  livePnl(callId: number): string | null {
    const rows = this.db.prepare("SELECT pnl_lamports FROM live_attempts WHERE call_id=? AND pnl_lamports IS NOT NULL")
      .all(callId);
    return rows.length ? String(rows.reduce((sum, row) => sum + BigInt(String(row.pnl_lamports)), 0n)) : null;
  }

  liveHalt(): Date | null {
    const row = this.db.prepare("SELECT value FROM control WHERE key='live_halted_until'").get();
    return row ? new Date(String(row.value)) : null;
  }

  liveLossSince(since: Date): bigint {
    const rows = this.db.prepare("SELECT pnl_lamports FROM live_attempts WHERE settled_at>=? AND pnl_lamports LIKE '-%'")
      .all(since.toISOString());
    return rows.reduce((sum, row) => sum - BigInt(String(row.pnl_lamports)), 0n);
  }

  liveEntryBlock(mint: string, cooldownHours: number, dailyMaxLossSol: number, now = new Date()): string | null {
    const until = this.liveHalt();
    if (until && until > now) return "Live buys halted until " + until.toISOString();
    if (this.liveLossSince(new Date(now.getTime() - 86_400_000)) >= BigInt(Math.floor(dailyMaxLossSol * 1e9))) {
      return "Daily loss limit reached";
    }
    if (cooldownHours && this.db.prepare(`SELECT 1 FROM live_attempts a JOIN live_trades t ON a.call_id=t.call_id
        WHERE t.mint=? AND a.side='buy' AND a.token_delta IS NOT NULL AND a.settled_at>=? LIMIT 1`)
        .get(mint, new Date(now.getTime() - cooldownHours * 3600_000).toISOString())) return "Mint in buy cooldown";
    return null;
  }

  queueAlert(key: string, content: string, now: Date): void {
    this.db.prepare("INSERT OR IGNORE INTO trade_alerts(event_key,content,retry_at) VALUES(?,?,?)")
      .run(key, content, now.toISOString());
  }

  // Persist the signature and claim the submission in the same transaction, before network I/O.
  registerAttempt(trade: LiveTrade, side: "buy" | "sell", signature: string, wallet: string,
    blockhash: string, expiry: number | null, route: string, now = new Date()): boolean {
    const buying = side === "buy";
    const state = buying ? "buying" : "selling";
    const field = buying ? "buy" : "sell";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const changed = this.db.prepare(`UPDATE live_trades SET ${field}_signature=?,${field}_expiry_block_height=?,updated_at=?
        WHERE call_id=? AND state=? AND ${field}_signature IS NULL`)
        .run(signature, expiry, now.toISOString(), trade.callId, state).changes;
      if (!changed) { this.db.exec("ROLLBACK"); return false; }
      this.db.prepare(`INSERT INTO live_attempts(signature,call_id,side,wallet,blockhash,route,submitted_at)
        VALUES(?,?,?,?,?,?,?)`).run(signature, trade.callId, side, wallet, blockhash, route, now.toISOString());
      this.db.exec("COMMIT");
      return true;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  settleAttempt(trade: LiveTrade, signature: string, fill: {
    sol: bigint; tokens: bigint; fee: bigint; failed: boolean
  }, dailyMaxLossSol: number, alert: boolean, now = new Date()): void {
    const at = now.toISOString();
    const sell = !!trade.exitReason;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.liveTrade(trade.callId);
      if (!current || !["buying","selling","uncertain"].includes(current.state) ||
          (sell ? current.sellSignature : current.buySignature) !== signature) {
        this.db.exec("ROLLBACK"); return;
      }
      const buy = sell ? this.db.prepare("SELECT sol_delta FROM live_attempts WHERE signature=? AND settled_at IS NOT NULL")
        .get(trade.buySignature) : null;
      if (sell && !buy?.sol_delta) throw new Error("Missing confirmed entry cost");
      const pnl = fill.failed ? -fill.fee : sell ? fill.sol + BigInt(String(buy!.sol_delta)) : null;
      const updated = this.db.prepare(`UPDATE live_attempts SET settled_at=?,sol_delta=?,token_delta=?,fee_lamports=?,
        pnl_lamports=? WHERE signature=? AND call_id=? AND settled_at IS NULL`).run(
        at, String(fill.sol), fill.failed ? null : String(fill.tokens), String(fill.fee),
        pnl === null ? null : String(pnl), signature, trade.callId);
      if (!updated.changes) throw new Error("Missing or duplicate swap receipt");
      if (fill.failed) {
        this.db.prepare("UPDATE live_trades SET state=?,error=?,updated_at=? WHERE call_id=?")
          .run(sell ? "open" : "failed", "Transaction failed on chain", at, trade.callId);
      } else if (sell) {
        this.db.prepare("UPDATE live_trades SET state='closed',error=NULL,updated_at=? WHERE call_id=?")
          .run(at, trade.callId);
      } else {
        this.db.prepare(`UPDATE live_trades SET state='open',token_amount=?,peak_value_lamports=entry_lamports,
          updated_at=?,error=NULL WHERE call_id=?`).run(String(fill.tokens), at, trade.callId);
      }
      const loss = this.liveLossSince(new Date(now.getTime() - 86_400_000));
      if (loss >= BigInt(Math.floor(dailyMaxLossSol * 1e9)) && (!this.liveHalt() || this.liveHalt()! <= now)) {
        const until = new Date(now.getTime() + 86_400_000).toISOString();
        this.db.prepare("INSERT OR REPLACE INTO control(key,value) VALUES ('live_halted_until',?)").run(until);
        if (alert) this.queueAlert("live-halt-" + signature,
          `Live losses reached ${Number(loss) / 1e9} SOL. New buys halted until ${until}. Exits remain active.`, now);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  updateLiveMark(callId: number, current: string, peak: string, stop: string, now = new Date()): void {
    this.db.prepare(`UPDATE live_trades SET current_value_lamports=?,peak_value_lamports=?,
      stop_value_lamports=?,updated_at=? WHERE call_id=? AND state='open'`)
      .run(current, peak, stop, now.toISOString(), callId);
  }

  beginLiveSell(callId: number, reason: string, now = new Date()): boolean {
    return this.db.prepare(`UPDATE live_trades SET state='selling',sell_signature=NULL,
      sell_expiry_block_height=NULL,exit_reason=?,updated_at=?
      WHERE call_id=? AND state='open'`).run(reason, now.toISOString(), callId).changes === 1;
  }

  interruptAttempt(trade: LiveTrade, signature: string | null, reason: string, expired = false): void {
    const sell = !!trade.exitReason;
    const state = signature && !expired ? "uncertain" : sell ? "open" : "failed";
    const field = sell ? "sell_signature" : "buy_signature";
    this.db.prepare(`UPDATE live_trades SET state=?,error=?,updated_at=?
      WHERE call_id=? AND state IN (?, 'uncertain') AND ${field} IS ?`)
      .run(state, reason.slice(0, 200), new Date().toISOString(), trade.callId, sell ? "selling" : "buying", signature);
  }

  saveReviewSession(id: string, wallet: string, expiresAt: string, now = new Date()): void {
    this.db.prepare("DELETE FROM review_sessions WHERE expires_at < ?").run(now.toISOString());
    this.db.prepare("UPDATE review_sessions SET revoked_at=? WHERE wallet_address=? AND revoked_at IS NULL")
      .run(now.toISOString(), wallet);
    this.db.prepare("INSERT INTO review_sessions(id,wallet_address,expires_at) VALUES (?,?,?)")
      .run(id, wallet, expiresAt);
  }

  isReviewSessionActive(id: string, wallet: string, now = new Date()): boolean {
    return !!this.db.prepare(`SELECT id FROM review_sessions WHERE id=? AND wallet_address=?
      AND expires_at>? AND revoked_at IS NULL`).get(id, wallet, now.toISOString());
  }

  revokeReviewSession(id: string, now = new Date()): void {
    this.db.prepare("UPDATE review_sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL")
      .run(now.toISOString(), id);
  }

  saveReviewChallenge(input: { nonce: string; wallet: string; message: string;
    origin: string; expiresAt: string }, now = new Date()): void {
    this.db.prepare("DELETE FROM review_challenges WHERE expires_at < ?").run(now.toISOString());
    this.db.prepare("INSERT INTO review_challenges(nonce,wallet_address,message,origin,expires_at) VALUES (?,?,?,?,?)")
      .run(input.nonce, input.wallet, input.message, input.origin, input.expiresAt);
  }

  getReviewChallenge(nonce: string, wallet: string, origin: string, now = new Date()): string | null {
    const row = this.db.prepare(`SELECT message FROM review_challenges
      WHERE nonce=? AND wallet_address=? AND origin=? AND consumed_at IS NULL AND expires_at>?`)
      .get(nonce, wallet, origin, now.toISOString()) as { message: string } | undefined;
    return row?.message ?? null;
  }

  consumeReviewChallenge(nonce: string, wallet: string, origin: string, now = new Date()): boolean {
    const row = this.db.prepare(`UPDATE review_challenges SET consumed_at=?
      WHERE nonce=? AND wallet_address=? AND origin=? AND consumed_at IS NULL AND expires_at>?
      RETURNING nonce`).get(now.toISOString(), nonce, wallet, origin, now.toISOString()) as
      { nonce: string } | undefined;
    return !!row;
  }

  recordHumanDecision(decision: Omit<HumanDecision, "recordedAt">, now = new Date()): HumanDecision {
    const recordedAt = now.toISOString();
    this.db.prepare("INSERT INTO human_decisions(call_id,action,decided_at,rationale,recorded_at) VALUES (?,?,?,?,?)")
      .run(decision.callId, decision.action, decision.decidedAt, decision.rationale, recordedAt);
    return { ...decision, recordedAt };
  }

  pendingDeskTrades(now: Date): DeskPaperTrade[] {
    this.db.prepare("UPDATE desk_paper SET state='expired',updated_at=? WHERE state='waiting' AND requested_at<?")
      .run(now.toISOString(), new Date(now.getTime() - 60_000).toISOString());
    return this.db.prepare("SELECT * FROM desk_paper WHERE state IN ('waiting','open')").all() as unknown as DeskPaperTrade[];
  }

  saveDeskTrade(prior: DeskPaperTrade, next: DeskPaperTrade, now: Date): void {
    const updated = this.db.prepare(`UPDATE desk_paper SET state=?, updated_at=?, entry_price_usd=?, value_usd=?,
      peak_usd=?, stop_usd=?, exit_reason=? WHERE call_id=? AND updated_at=? AND state=?`)
      .run(next.state, now.toISOString(), next.entry_price_usd, next.value_usd, next.peak_usd, next.stop_usd,
        next.exit_reason, prior.call_id, prior.updated_at, prior.state);
    if (updated.changes && this.paperAlerts && next.state === "closed") {
      this.queueAlert("desk-paper-" + next.call_id,
        `PAPER BUY #${next.call_id} · ${next.exit_reason} · P&L $${(next.value_usd! - 50).toFixed(2)}`, now);
    }
  }

  recordReviewChoice(decision: Omit<HumanDecision, "recordedAt">,
    live: { mint: string; lamports: string; maxOpen: number; cooldownHours: number; dailyMaxLossSol: number } | null,
    now = new Date(), paper?: { mint: string; maxOpen: number; cooldownHours: number }): HumanDecision | null {
    const recordedAt = now.toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.db.prepare("SELECT 1 FROM human_decisions WHERE call_id=? LIMIT 1")
        .get(decision.callId);
      if (previous) { this.db.exec("ROLLBACK"); return null; }
      if (!live && paper && decision.action === "BUY") {
        const active = this.pendingDeskTrades(now);
        const since = new Date(now.getTime() - paper.cooldownHours * 3600_000).toISOString();
        const recent = this.db.prepare("SELECT 1 FROM desk_paper WHERE mint=? AND state!='expired' AND requested_at>=?")
          .get(paper.mint, since);
        if (recent || active.length >= paper.maxOpen || active.some(p => p.mint === paper.mint)) {
          this.db.exec("ROLLBACK"); return null;
        }
        this.db.prepare("INSERT INTO desk_paper(call_id,mint,state,requested_at,updated_at) VALUES (?,?,'waiting',?,?)")
          .run(decision.callId, paper.mint, recordedAt, recordedAt);
      }
      if (live && decision.action === "BUY") {
        const count = this.db.prepare("SELECT count(*) n FROM live_trades WHERE state IN ('buying','open','selling','uncertain')")
          .get() as { n: number };
        if (this.liveEntryBlock(live.mint, live.cooldownHours, live.dailyMaxLossSol, now) ||
            count.n >= live.maxOpen || !this.claimLiveBuy(decision.callId, live.mint, live.lamports, now)) {
          this.db.exec("ROLLBACK"); return null;
        }
      }
      this.db.prepare("INSERT INTO human_decisions(call_id,action,decided_at,rationale,recorded_at) VALUES (?,?,?,?,?)")
        .run(decision.callId, decision.action, decision.decidedAt, decision.rationale, recordedAt);
      this.db.exec("COMMIT");
      return { ...decision, recordedAt };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  reviewItems(limit = 100): ReviewItem[] {
    const rows = this.db.prepare(`SELECT s.call_id,s.body,s.decision_json,s.model_json,s.received_at,
      (SELECT action FROM human_decisions h WHERE h.call_id=s.call_id ORDER BY h.id DESC LIMIT 1) human_action,
      (SELECT rationale FROM human_decisions h WHERE h.call_id=s.call_id ORDER BY h.id DESC LIMIT 1) human_rationale,
      (SELECT decided_at FROM human_decisions h WHERE h.call_id=s.call_id ORDER BY h.id DESC LIMIT 1) human_decided_at,
      (SELECT count(*) FROM human_decisions h WHERE h.call_id=s.call_id) revision_count,
      p.status paper_status, l.state live_state, d.state desk_state
      FROM signals s LEFT JOIN paper_positions p ON p.call_id=s.call_id
      LEFT JOIN live_trades l ON l.call_id=s.call_id
      LEFT JOIN desk_paper d ON d.call_id=s.call_id
      WHERE json_extract(s.body,'$.caller.certifiedAtCall')=1
      ORDER BY CASE WHEN l.state IN ('open','buying','selling','uncertain') THEN 0
        WHEN d.state IN ('open','waiting') THEN 1 ELSE 2 END,
        s.received_at DESC,s.call_id DESC LIMIT ?`).all(limit) as unknown as Array<{
      call_id: number; body: string; decision_json: string | null; model_json: string | null;
      received_at: string; human_action: "BUY" | "SKIP" | null;
      human_rationale: string | null; human_decided_at: string | null;
      revision_count: number; paper_status: "open" | "closed" | null; live_state: string | null; desk_state: string | null
    }>;
    return rows.map((row) => ({
      callId: row.call_id, signal: JSON.parse(row.body) as Signal,
      picker: row.decision_json ? JSON.parse(row.decision_json) as Decision : null,
      model: row.model_json ? JSON.parse(row.model_json) as unknown : null,
      receivedAt: row.received_at, humanAction: row.human_action,
      humanRationale: row.human_rationale, humanDecidedAt: row.human_decided_at,
      revisionCount: row.revision_count, paperStatus: row.paper_status,
      deskPaper: row.desk_state ? this.db.prepare("SELECT * FROM desk_paper WHERE call_id=?")
        .get(row.call_id) as unknown as DeskPaperTrade : null,
      liveTrade: row.live_state ? this.liveTrade(row.call_id) : null,
    }));
  }

  reviewSignal(callId: number): Signal | null {
    const row = this.db.prepare("SELECT body FROM signals WHERE call_id=?").get(callId) as
      { body: string } | undefined;
    return row ? JSON.parse(row.body) as Signal : null;
  }

  claim(signal: Signal, signature: string, body: string, now = new Date()): boolean {
    const result = this.db.prepare("INSERT OR IGNORE INTO signals (call_id,signature,body,received_at) VALUES (?,?,?,?)")
      .run(signal.callId, signature, body, now.toISOString());
    return result.changes === 1;
  }

  signalState(callId: number): { signature: string; state: string; decision_json: string | null } | null {
    return (this.db.prepare("SELECT signature,state,decision_json FROM signals WHERE call_id=?").get(callId) as
      { signature: string; state: string; decision_json: string | null } | undefined) ?? null;
  }

  reclaimFailed(callId: number, signature: string, body: string): boolean {
    return this.db.prepare("UPDATE signals SET signature=?,state='received',error=NULL WHERE call_id=? AND state='error' AND body=?")
      .run(signature, callId, body).changes === 1;
  }

  positionByCallId(callId: number): PaperPosition | null {
    return (this.db.prepare("SELECT * FROM paper_positions WHERE call_id=?").get(callId) as unknown as PaperPosition | undefined) ?? null;
  }

  pending(): Array<{ call_id: number; body: string }> {
    return this.db.prepare("SELECT call_id,body FROM signals WHERE state IN ('received','error') ORDER BY call_id")
      .all() as unknown as Array<{ call_id: number; body: string }>;
  }

  markProcessed(callId: number, decision: Decision): void {
    this.db.prepare("UPDATE signals SET state='processed', decision_json=?, error=NULL WHERE call_id=?")
      .run(JSON.stringify(decision), callId);
  }

  prepareTelegram(callId: number, mint: string, chatId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO telegram_deliveries(call_id,mint,chat_id) VALUES (?,?,?)")
      .run(callId, mint, chatId);
  }

  preparedTelegram(): Array<{ call_id: number; mint: string; chat_id: string }> {
    return this.db.prepare("SELECT call_id,mint,chat_id FROM telegram_deliveries WHERE status='prepared'")
      .all() as unknown as Array<{ call_id: number; mint: string; chat_id: string }>;
  }

  claimTelegramAttempt(callId: number, now = new Date()): boolean {
    return this.db.prepare("UPDATE telegram_deliveries SET status='attempted',attempted_at=? WHERE call_id=? AND status='prepared'")
      .run(now.toISOString(), callId).changes === 1;
  }

  markTelegramResult(callId: number, sent: boolean, now = new Date()): void {
    this.db.prepare("UPDATE telegram_deliveries SET status=?,sent_at=? WHERE call_id=? AND status='attempted'")
      .run(sent ? "sent" : "failed", sent ? now.toISOString() : null, callId);
  }

  saveModelResult(callId: number, result: unknown): void {
    this.db.prepare("UPDATE signals SET model_json=? WHERE call_id=?").run(JSON.stringify(result), callId);
  }

  markError(callId: number, error: string): void {
    this.db.prepare("UPDATE signals SET state='error', error=? WHERE call_id=?").run(error.slice(0, 200), callId);
  }

  cachedJev(callId: number): JevJudgment | null {
    const row = this.db.prepare("SELECT judgment_json FROM jev_cache WHERE call_id=?").get(callId) as { judgment_json: string } | undefined;
    return row ? JSON.parse(row.judgment_json) as JevJudgment : null;
  }

  saveJev(callId: number, judgment: JevJudgment): void {
    this.db.prepare("INSERT OR REPLACE INTO jev_cache (call_id,judgment_json) VALUES (?,?)")
      .run(callId, JSON.stringify(judgment));
  }

  boughtRecently(mint: string, since: Date): boolean {
    return !!this.db.prepare("SELECT 1 FROM paper_positions WHERE mint=? AND entry_at>=? LIMIT 1")
      .get(mint, since.toISOString());
  }

  openCount(): number {
    return (this.db.prepare("SELECT count(*) n FROM paper_positions WHERE status='open'").get() as { n: number }).n;
  }

  lossSince(since: Date): number {
    const row = this.db.prepare("SELECT coalesce(sum(pnl_sol),0) loss FROM paper_events WHERE at>=? AND pnl_sol<0")
      .get(since.toISOString()) as { loss: number };
    return -row.loss;
  }

  haltedUntil(): Date | null {
    const row = this.db.prepare("SELECT value FROM control WHERE key='halted_until'").get() as { value: string } | undefined;
    return row ? new Date(row.value) : null;
  }

  halt(until: Date): void {
    this.db.prepare("INSERT OR REPLACE INTO control(key,value) VALUES ('halted_until',?)").run(until.toISOString());
    if (this.paperAlerts) this.queueAlert("paper-halt-" + until.toISOString(),
      "Paper loss limit reached. Picker halted until " + until.toISOString(), new Date());
  }

  openPaperPosition(signal: Signal, solAmount: number, entryPriceUsd: number,
    maxOpenPositions: number, boughtSince: Date, now = new Date()): PaperPosition {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.openCount() >= maxOpenPositions) throw new Error("MAX_OPEN_POSITIONS");
      if (this.boughtRecently(signal.mint, boughtSince)) throw new Error("BUY_COOLDOWN");
      this.db.prepare(`INSERT INTO paper_positions
        (call_id,mint,entry_price_usd,entry_sol,remaining_fraction,peak_multiple,realized_sol,entry_at,status)
        VALUES (?,?,?,?,1,1,0,?,'open')`)
        .run(signal.callId, signal.mint, entryPriceUsd, solAmount, now.toISOString());
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.db.prepare("SELECT * FROM paper_positions WHERE call_id=?").get(signal.callId) as unknown as PaperPosition;
  }

  openPositions(): PaperPosition[] {
    return this.db.prepare("SELECT * FROM paper_positions WHERE status='open'").all() as unknown as PaperPosition[];
  }

  recordPaperQuote(position: PaperPosition, priceUsd: number, liquidityUsd: number, now = new Date()): number {
    const multiple = priceUsd / position.entry_price_usd;
    const result = this.db.prepare(`INSERT INTO paper_quotes(position_id,captured_at,price_usd,liquidity_usd,multiple_now,peak_so_far)
      VALUES (?,?,?,?,?,?)`).run(position.id, now.toISOString(), priceUsd, liquidityUsd,
      multiple, Math.max(position.peak_multiple, multiple));
    return Number(result.lastInsertRowid);
  }

  exitFeatures(position: PaperPosition, priceUsd: number, liquidityUsd: number, now: Date): ExitFeatures {
    const first = this.db.prepare("SELECT liquidity_usd FROM paper_quotes WHERE position_id=? ORDER BY captured_at,id LIMIT 1")
      .get(position.id) as { liquidity_usd: number } | undefined;
    const prior = this.db.prepare(`SELECT price_usd FROM paper_quotes WHERE position_id=? AND captured_at<=?
      ORDER BY captured_at DESC,id DESC LIMIT 1`).get(position.id,
      new Date(now.getTime() - 300_000).toISOString()) as { price_usd: number } | undefined;
    const multiple = priceUsd / position.entry_price_usd;
    const peak = Math.max(position.peak_multiple, multiple);
    return {
      multiple_now: multiple, peak_so_far: peak, drawdown_from_peak: multiple / peak - 1,
      liquidity_change: liquidityUsd / Math.max(first?.liquidity_usd ?? liquidityUsd, 1) - 1,
      age_minutes: Math.max(0, (now.getTime() - Date.parse(position.entry_at)) / 60_000),
      return_5m: prior && prior.price_usd > 0 ? priceUsd / prior.price_usd - 1 : null,
    };
  }

  recordExitScore(quoteId: number, positionId: number, result: {
    recommendation: "SELL" | "HOLD"; nearAthProbability: number; modelVersion: string
  }, applied: boolean): void {
    this.db.prepare(`INSERT INTO paper_exit_scores
      (quote_id,position_id,recommendation,probability,model_version,applied) VALUES (?,?,?,?,?,?)`)
      .run(quoteId, positionId, result.recommendation, result.nearAthProbability, result.modelVersion, Number(applied));
  }

  recordPaperExit(position: PaperPosition, kind: string, fraction: number, multiple: number, now = new Date()): PaperPosition {
    if (!Number.isFinite(fraction) || fraction <= 0) throw new Error("Invalid exit fraction");
    const sold = position.remaining_fraction - fraction <= 0.000001 ? position.remaining_fraction : fraction;
    const proceeds = position.entry_sol * sold * multiple;
    const pnl = proceeds - position.entry_sol * sold;
    const remaining = Math.max(0, position.remaining_fraction - sold);
    const peak = Math.max(position.peak_multiple, multiple);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const event = this.db.prepare("INSERT INTO paper_events(position_id,at,kind,multiple,fraction,proceeds_sol,pnl_sol) VALUES (?,?,?,?,?,?,?)")
        .run(position.id, now.toISOString(), kind, multiple, sold, proceeds, pnl);
      if (this.paperAlerts) this.queueAlert("paper-" + event.lastInsertRowid,
        `PAPER #${position.call_id} · ${kind} · sold ${sold * 100}% · P&L ${pnl.toFixed(8)} SOL`, now);
      const updated = this.db.prepare(`UPDATE paper_positions SET remaining_fraction=?,peak_multiple=?,realized_sol=realized_sol+?,status=?,
        rung_2x=?,rung_4x=? WHERE id=? AND status='open' AND remaining_fraction=?`)
        .run(remaining, peak, pnl, remaining <= 0.000001 ? "closed" : "open",
          position.rung_2x || Number(kind === "tp_2x"), position.rung_4x || Number(kind === "tp_4x"), position.id, position.remaining_fraction);
      if (!updated.changes) throw new Error("Paper exit is stale");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.db.prepare("SELECT * FROM paper_positions WHERE id=?").get(position.id) as unknown as PaperPosition;
  }

  updatePeak(positionId: number, multiple: number): void {
    this.db.prepare("UPDATE paper_positions SET peak_multiple=max(peak_multiple,?) WHERE id=?").run(multiple, positionId);
  }

  close(): void { this.db.close(); }
}
