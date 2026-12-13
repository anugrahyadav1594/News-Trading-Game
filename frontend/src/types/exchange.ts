export type UserRole = "PLAYER" | "ADMIN";

export type GameStatus =
  | "DRAFT"
  | "CONFIGURED"
  | "LOBBY"
  | "MAIN_TRADING"
  | "PAUSED"
  | "SHORT_SETTLEMENT"
  | "SETTLING"
  | "COMPLETED"
  | "ARCHIVED";

/**
 * Order intents the server understands. The participant order-entry surface only
 * exposes BUY_LONG and SHORT_SELL; SELL_LONG / BUY_TO_COVER are generated
 * server-side by the SQUARE OFF control, never typed by a player.
 */
export type OrderIntent = "BUY_LONG" | "SELL_LONG" | "SHORT_SELL" | "BUY_TO_COVER";

/**
 * The action a participant actually presses. SELL is resolved by the server
 * against the live position: a long sale when shares are held, a short sale when
 * the position is flat. The frontend must never decide this from its own copy.
 */
export type OrderAction = "BUY" | "SELL";

export interface SellPreview {
  symbol: string;
  requested_quantity: number;
  accepted: boolean;
  resolved_intent: OrderIntent | null;
  side_effect: "SELL_POSITION" | "SHORT_SELL" | null;
  long_available_quantity: number;
  long_total_quantity: number;
  short_open_quantity: number;
  label: "SELL POSITION" | "SHORT SELL" | "SELL";
  minimum_quantity: number;
  maximum_long_quantity: number;
  allow_simultaneous_long_short: boolean;
  reason: string;
  short_limit_per_player: number;
  borrow_pool_available: number;
}

/** How a square-off closed the position. */
export interface SquareOffPreview {
  symbol: string;
  side: "LONG" | "SHORT";
  quantity: number;
  closing_side: "BUY" | "SELL";
  intent: OrderIntent;
  /**
   * The price a close would print at right now: the bid for a long, the ask for a
   * short. Not the mark.
   */
  estimated_price: string | null;
  estimated_proceeds: string | null;
  best_bid: string | null;
  best_ask: string | null;
  spread: string | null;
  /** MTM P&L at the official mark. "Worth on paper". */
  unrealized_pnl: string;
  /** Pre-fee P&L at `estimated_price`. "If I close now". */
  executable_pnl?: string | null;
  estimated_close_fee?: string | null;
  estimated_net_close_pnl?: string | null;
  /** The official mark the MTM figure was computed from. */
  mark_price?: string | null;
  quote_version?: number | null;
  quote_timestamp?: string | null;
  quote_fingerprint?: string | null;
  net_position_quantity: number;
  position_id?: string | null;
  position_side?: "LONG" | "SHORT";
  execution: string;
  remark: string;
  price_is_indicative: boolean;
  liquidity?: Record<string, unknown> | null;
}

export interface SquareOffResult {
  symbol: string;
  side: "LONG" | "SHORT";
  closing_side: "BUY" | "SELL";
  intent: OrderIntent;
  status: string;
  remark: string;
  requested_quantity: number;
  filled_quantity: number;
  remaining_quantity: number;
  /** The price the dealer actually printed. */
  average_price: string | null;
  filled_notional: string;
  /** Realised P&L from the actual fill, net of fees. */
  realized_pnl: string;
  net_position_quantity: number;
  position_id?: string | null;
  position_side?: "LONG" | "SHORT";
  /** Quantity still open after the fill: > 0 means this was a partial close. */
  long_position_quantity_after?: number;
  short_position_quantity_after?: number;
  fully_closed: boolean;
  idempotent_replay: boolean;
  warnings: string[];
  /** The price the quote promised; compare with `average_price` to audit the fill. */
  quoted_price?: string | null;
  quoted_quote_fingerprint?: string | null;
  quote?: QuoteVersionInfo & {
    price_basis?: string;
    tick_size?: string;
    last_traded_price?: string | null;
    semantics?: Record<string, string>;
  };
  price_promised_honoured?: boolean;
  estimated_exit_fee?: string | null;
  realized_pnl_net_of_fees?: string | null;
  order_id: string;
  client_order_id: string;
  sequence_num: number;
  executed_at: string;
  portfolio: Record<string, string>;
}
export type OrderPriceType = "MARKET" | "LIMIT";

export interface UserSummary {
  user_id: string;
  email: string;
  username: string;
  display_name: string;
  role: UserRole;
  institution: string | null;
}

export interface AuthResponse {
  access_token: string;
  token_type: string;
  user: UserSummary;
}

export interface ClockInfo {
  game_id: string;
  status: GameStatus;
  server_time: string;
  phase_started_at: string | null;
  phase_ends_at: string | null;
  remaining_phase_sec: number;
  trading_duration_sec: number;
  settlement_duration_sec: number;
  is_trading_open: boolean;
  is_close_only_phase: boolean;
  is_completed: boolean;
}

export interface GameSummary {
  game_id: string;
  code: string;
  name: string;
  status: GameStatus;
  starting_cash: string;
  starting_shares_per_stock: number;
  scenario_id?: string | null;
  scenario_version?: number | null;
  scenario_seed?: number | null;
  trading_duration_sec: number;
  settlement_duration_sec: number;
  tick_size: string;
  initial_margin_ratio: string;
  maintenance_margin_ratio: string;
  critical_margin_ratio: string;
  margin_call_grace_sec: number;
  default_short_pool_shares: number;
  short_position_limit_per_stock: number;
  allow_simultaneous_long_short: boolean;
  market_order_collar_pct: string;
  simulation_volatility_scale?: string;
  simulation_sentiment_scale?: string;
  participant_count?: number;
  joined?: boolean;
  tournament_code?: string | null;
  /**
   * Game fee rate in basis points. Present on the account snapshot; declared here
   * too so the positions table can explain a close estimate before one arrives.
   */
  transaction_fee_bps?: string;
  clock: ClockInfo;
}

/** Participant-driven live price overlay (reference + bounded flow impact). */
export interface MarketImpact {
  reference_price: string;
  live_price: string;
  net_executed_quantity: string;
  normalised_imbalance: number;
  impact_alpha: string;
  impact_fraction: number;
  impact_pct: number;
  executed_buy_quantity: string;
  executed_sell_quantity: string;
  reference_flow_quantity: string;
  decay_half_life_sec: number;
}

/** Sequential replay position, derived from the authoritative clock. */
export interface ReplayPosition {
  state: "REPLAYING" | "EXHAUSTED" | "NOT_STARTED";
  record_count: number;
  historical_record_count: number;
  live_record_count: number;
  records_consumed: number;
  current_sequence_no: number | null;
  next_sequence_no: number | null;
  candle_index: number;
  interval_sec: number;
  exhausted: boolean;
  exhausted_at_sequence_no: number | null;
  terminal_price: string | null;
}

export interface StockMarketItem {
  stock_id: string;
  symbol: string;
  company_name: string;
  sector: string;
  opening_price: string;
  initial_allocation_shares?: number;
  tick_size: string;
  shortable: boolean;
  short_position_limit: number;
  exposure_profile?: Record<string, number>;
  /** Last traded price — present only after a real execution. */
  last_traded_price: string | null;
  has_trades?: boolean;
  /**
   * Executable live price: the historical reference plus participant impact.
   * This is what the order book, fills and valuation use.
   */
  market_price?: string;
  /** Immutable historical reference price for the same instant (no impact). */
  reference_price?: string;
  /** Same as market_price; named explicitly for the overlay on the chart. */
  live_price?: string;
  /** Participant order-flow inputs behind the live price. */
  impact?: MarketImpact | null;
  /** Sequential replay position for the instrument. */
  replay?: ReplayPosition | null;
  /** Opening price of the candle currently on the tape. */
  candle_open?: string;
  candle_sequence_no?: number;
  candle_formation_sec?: number;
  historical_record_count?: number;
  candle_interval_sec?: number;
  market_elapsed_sec?: number;
  fundamental_ref_price: string;
  official_mtm_price: string;
  best_bid: string | null;
  best_ask: string | null;
  /** Monotonic quote version and the instant the quote was published. */
  quote_version?: number | null;
  quote_timestamp?: string | null;
  change_pct_from_open?: string;
  borrow_pool?: {
    total_pool_shares: number;
    borrowed_shares: number;
    reserved_Order_shares?: number;
    reserved_order_shares?: number;
    remaining_shares: number;
  };
}

export interface BookLevel {
  price: string;
  quantity: number | null;
  order_count: number;
  simulated?: boolean;
  infinite?: boolean;
}

export interface OrderBookDepth {
  stock_id: string;
  symbol: string;
  bids: BookLevel[];
  asks: BookLevel[];
  best_bid: string | null;
  best_ask: string | null;
  spread: string | null;
  liquidity_mode?: string;
}

/** Chart window selectors. `candles` shows the full 10-second candle series. */
export type CandleWindow = "candles" | "1m" | "5m" | "session";

export interface CandleBar {
  time: number;
  bucket_start: string | null;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** 1-based chart record ordinal; unique across history and live playback. */
  sequence_no?: number;
  /** Live candle index (0 = first live candle after the historical block). */
  candle_index?: number;
  historical_record_count?: number;
  direction?: "BULLISH" | "BEARISH" | "NEUTRAL";
  formation_pct?: number;
  source_label?: string | null;
  source_final_ohlc?: { open: number; high: number; low: number; close: number } | null;
  market_price?: number;
  source_volume?: number | null;
  ref_price?: number;
  mtm_price?: number;
  is_pre_session?: boolean;
  is_final?: boolean;
  is_synthetic?: boolean;
  source_sequence_no?: number | null;
  formation_elapsed_sec?: number;
  event_markers?: Array<{ event_id: string; time: number; headline: string; news_type: string; symbol: string }>;
}

export interface LongHoldingItem {
  stock_id: string;
  symbol: string;
  /**
   * Server-assigned identity of this book (`<game>:<stock>:LONG`). A long and a
   * short in the same stock are independent positions, so a close request names
   * the position instead of relying on the symbol.
   */
  position_id?: string | null;
  company_name?: string;
  available_quantity: number;
  reserved_sell_quantity: number;
  total_quantity: number;
  avg_entry_price: string;
  /** Official MTM mark (the server's valuation price). */
  mtm_price: string | null;
  /** Same mark, named as the contract calls it. */
  mark_price?: string | null;
  last_traded_price?: string | null;
  has_trades?: boolean;
  market_value: string;
  /** MTM P&L: (mark - basis) * qty. "Worth on paper". */
  unrealized_pnl: string;
  /**
   * Executable close price for this book: the best bid for a long. This is the
   * price a square-off actually prints at, and it is NOT the mark.
   */
  executable_price?: string | null;
  /** Pre-fee P&L at the executable price. */
  executable_pnl?: string | null;
  estimated_close_fee?: string | null;
  estimated_net_close_pnl?: string | null;
  best_bid?: string | null;
  best_ask?: string | null;
  /** Monotonic quote version the row was priced from. */
  quote_version?: number | null;
  quote_timestamp?: string | null;
  quote_status?: "OK" | "STALE" | "NO_POSITION" | string | null;
  realized_pnl?: string;
  position_side?: "LONG";
}

export interface ShortPositionItem {
  stock_id: string;
  symbol: string;
  /** Server-assigned identity of this book (`<game>:<stock>:SHORT`). */
  position_id?: string | null;
  company_name?: string;
  borrowed_quantity: number;
  reserved_cover_quantity: number;
  avg_short_price: string;
  mtm_price: string | null;
  mark_price?: string | null;
  last_traded_price?: string | null;
  has_trades?: boolean;
  short_liability: string;
  sale_proceeds_locked: string;
  margin_collateral_locked: string;
  required_maintenance_margin: string;
  unrealized_pnl: string;
  margin_ratio: string | null;
  margin_status: "HEALTHY" | "WARNING" | "MARGIN_CALL" | "LIQUIDATING";
  margin_call_deadline_at: string | null;
  /** Executable cover price: the best ask. A short is bought back at the ask. */
  executable_price?: string | null;
  executable_pnl?: string | null;
  estimated_close_fee?: string | null;
  estimated_net_close_pnl?: string | null;
  best_bid?: string | null;
  best_ask?: string | null;
  quote_version?: number | null;
  quote_timestamp?: string | null;
  quote_status?: "OK" | "STALE" | "NO_POSITION" | string | null;
  realized_pnl?: string;
  position_side?: "SHORT";
}

export interface PortfolioValuation {
  game_participant_id: string;
  /**
   * Monotonic account version, bumped by the server on every financial mutation.
   * The client applies only a strictly newer value, so a late REST response can
   * never resurrect a position that a newer socket snapshot already closed.
   */
  portfolio_version?: number;
  /** Server wall-clock when the snapshot was computed. */
  server_timestamp?: string | null;
  /** Version of the price map every row in this snapshot was priced from. */
  price_map_fingerprint?: string | null;
  /** Game's transaction fee rate, so the UI can explain a close estimate. */
  transaction_fee_bps?: string;
  available_cash: string;
  order_reserved_cash: string;
  short_proceeds_locked: string;
  short_margin_locked: string;
  unfunded_settlement_debt: string;
  realized_pnl: string;
  unrealized_long_pnl: string;
  unrealized_short_pnl: string;
  long_market_value: string;
  short_buyback_liability: string;
  short_liability?: string;
  /** Every reserved-cash bucket, so the client never has to add them up itself. */
  reserved_cash_total?: string;
  unrealized_pnl_total?: string;
  net_worth: string;
  starting_net_worth: string;
  initial_net_worth?: string;
  total_return_pct: string;
  net_pnl?: string;
  long_holdings: LongHoldingItem[];
  short_positions: ShortPositionItem[];
  /** Per-instrument quote versions, for freshness display. */
  quotes?: Record<string, QuoteVersionInfo>;
}

export interface QuoteVersionInfo {
  quote_version: number;
  quote_timestamp: string | null;
  best_bid: string | null;
  best_ask: string | null;
  mark_price: string | null;
  status?: string;
}

export interface OrderRecord {
  order_id: string;
  /** "SQUARE OFF" for closes issued from the positions table, otherwise null. */
  remark?: string | null;
  client_order_id: string | null;
  stock_id: string;
  symbol: string;
  intent: OrderIntent;
  /** The action submitted (BUY / SELL) when the caller used the unified action. */
  action?: OrderAction | null;
  /** Why the server chose SELL_LONG or SHORT_SELL for a unified SELL. */
  sell_resolution?: string | null;
  long_available_at_submit?: number | null;
  side: "BUY" | "SELL";
  price_type: OrderPriceType;
  time_in_force: string;
  limit_price: string | null;
  collar_price: string | null;
  quantity: number;
  filled_quantity: number;
  remaining_quantity: number;
  avg_fill_price: string | null;
  status: string;
  reject_reason: string | null;
  cancel_reason: string | null;
  is_forced_liquidation: boolean;
  submitted_at: string;
  updated_at: string;
  /** Set for a GTD order: when the exchange will retire it. Null otherwise. */
  expires_at?: string | null;
}

export interface TradeRecord {
  trade_id: string;
  order_id: string | null;
  symbol: string;
  side: "BUY" | "SELL";
  price: string;
  quantity: number;
  notional: string;
  is_forced_liquidation: boolean;
  executed_at: string;
  /** BUY_LONG / SHORT_SELL open exposure; SELL_LONG / BUY_TO_COVER close it. */
  intent?: OrderIntent | null;
  /** Server-side order remark, e.g. "SQUARE OFF" for closes from the Positions table. */
  remark?: string | null;
}

export interface SurveillanceDashboard {
  game_id: string;
  status: GameStatus;
  clock: ClockInfo;
  invariants: {
    passed: boolean;
    participant_count: number;
    violations: string[];
  };
  stocks: Array<{
    symbol: string;
    ltp: string | null;
    ref_price: string;
    mtm_price: string;
    best_bid: string | null;
    best_ask: string | null;
    pool_total: number;
    pool_borrowed: number;
    pool_remaining: number;
    open_orders: number;
  }>;
  participants: Array<{
    game_participant_id: string;
    tournament_code: string;
    username: string;
    display_name: string;
    net_worth: string;
    available_cash: string;
    short_margin_locked: string;
    short_liability: string;
    unfunded_debt: string;
    margin_call_positions: number;
    realized_pnl: string;
  }>;
  recent_trades: Array<{
    trade_id: string;
    symbol: string;
    price: string;
    quantity: number;
    buyer_username: string;
    seller_username: string;
    is_forced: boolean;
    executed_at: string;
  }>;
}

export interface AuditEntry {
  seq_id: number;
  audit_id: string;
  actor_user_id: string | null;
  actor_role: string;
  event_type: string;
  entity_type: string;
  entity_id: string;
  reason: string | null;
  payload: Record<string, unknown>;
  correlation_id: string | null;
  entry_hash: string;
  prev_hash: string | null;
  created_at: string;
}

/** Live wall-clock view of the authoritative game clock. */
export interface ServerAnchoredClock {
  /** Server ISO timestamp the countdown is anchored to. */
  server_time: string;
  /** Authoritative remaining seconds for the active phase. */
  remaining_phase_sec: number;
  status: GameStatus;
}

/** Result of the administrator market-data import scan. */
export interface MarketDataImportResult {
  directory: string;
  files_found: string[];
  files_missing: string[];
  datasets: Array<Record<string, unknown>>;
  errors: Array<Record<string, unknown>>;
}

/** Imported OHLC dataset with its validation audit summary. */
export interface MarketDataSetSummary {
  id: string;
  filename: string;
  format: string;
  record_count: number;
  valid_record_count: number;
  rejected_record_count: number;
  sha256: string;
  imported_at: string;
  last_seen_at: string | null;
  validation: Record<string, unknown>;
  first_record: { sequence_no: number; sequence_label: string; open: string; high: string; low: string; close: string } | null;
  last_record: { sequence_no: number; sequence_label: string; open: string; high: string; low: string; close: string } | null;
}

/** Current dataset-to-equity assignment for one tournament game. */
export interface MarketDataAssignment {
  game_id: string;
  game_status: string;
  locked: boolean;
  mappings: Array<{
    symbol: string;
    company_name: string;
    dataset_id: string;
    dataset_filename: string;
    record_count: number;
    rejected_record_count: number;
    historical_record_count: number;
    playback_records: number;
    assigned_at: string | null;
  }>;
}

/** Dataset listing envelope returned by the administrator market-data endpoint. */
export interface MarketDatasetListing {
  directory: string;
  files_on_disk: string[];
  workbook_present: boolean;
  datasets: MarketDataSetSummary[];
}

/** Complete authoritative state used to resume after a refresh/reconnect. */
export interface MarketReconnectState {
  server_time: string;
  market_elapsed_sec: number;
  candle_interval_sec: number;
  candle_update_sec: number;
  stocks: StockMarketItem[];
  candlesBySymbol: Record<string, CandleBar[]>;
  open_orders: OrderRecord[];
  portfolio: Record<string, unknown> | null;
  game: Record<string, unknown> | null;
}
