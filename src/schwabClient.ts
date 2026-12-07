import type {
  OptionQuote,
  PriceHistoryResponse,
  SchwabOrder,
  SchwabOrderRequest,
  SchwabOrderStatus,
  SchwabQuoteResponse,
  SchwabInstrumentSearchProjection,
  SchwabInstrumentResponse,
  SchwabMoversIndexSymbol,
  SchwabMoversSort,
  SchwabMoversFrequency,
  SchwabMoversResponse,
  PutCreditSpread,
} from "./types.js";
import type {
  SchwabAccount,
  SchwabAccountTransactionHistory,
  SchwabCurrentBalances,
  SchwabPosition,
  SchwabTransaction,
  SchwabUserPreference,
  SchwabOptionContractEvidence,
  SchwabOptionDeliverableEvidence,
  SchwabAccountSettlementEvidence,
} from "./schwabApiTypes.js";
import {
  SCHWAB_TRANSACTION_EVIDENCE_TYPES,
  transactionEvidencePath,
  transactionEvidenceRows,
} from "./accountTransactionEvidence.js";
import type {
  SchwabAccountTransactionEvidence,
  SchwabTransactionEvidenceRequest,
} from "./accountTransactionEvidence.js";
import { differenceInDays, format, parse, startOfYear } from "date-fns";

const SCHWAB_API_BASE_URL = "https://api.schwabapi.com";

/**
 * Normalize a Schwab epoch-millisecond field into a usable timestamp.
 *
 * Schwab reports an unknown timestamp as `0`, `null`, or an absent field. All three mean the
 * same thing to a consumer - "this provider did not tell me when the data is from" - so they
 * collapse to `null` rather than to a 1970 date that would look like extremely stale data.
 */
function epochMillis(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

interface SchwabOptionChainResponse {
  /** Chain-level underlying symbol; can be absent on a malformed response. */
  symbol?: string;
  status: string;
  /** Schwab marks the whole chain response delayed or live; absent on some responses. */
  isDelayed?: boolean;
  /** Schwab marks whether the underlying is an index; absent on some responses. */
  isIndex?: boolean | null;
  underlying?: { symbol: string; last: number };
  putExpDateMap?: Record<
    string,
    Record<string, SchwabOptionContract[] | undefined> | undefined
  >;
  callExpDateMap?: Record<
    string,
    Record<string, SchwabOptionContract[] | undefined> | undefined
  >;
}

/** Raw Schwab option deliverable line, preserved as broker evidence. */
interface SchwabOptionDeliverableRaw {
  symbol: string;
  assetType: string;
  deliverableUnits: string | number;
  currencyType?: string | null;
}

interface SchwabOptionContract {
  putCall: "PUT" | "CALL";
  quoteTimeInLong?: number | null;
  tradeTimeInLong?: number | null;
  optionRoot?: string | null;
  isIndexOption?: boolean | null;
  isNonStandard?: boolean | null;
  isMini?: boolean | null;
  optionDeliverablesList?: SchwabOptionDeliverableRaw[] | null;
  deliverableNote?: string | null;
  symbol: string;
  description: string;
  exchangeName: string;
  bid: number;
  ask: number;
  last: number;
  mark: number;
  bidSize: number;
  askSize: number;
  lastSize: number;
  highPrice: number;
  lowPrice: number;
  openPrice: number;
  closePrice: number;
  totalVolume?: number | null;
  tradeDate: number | null;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho: number;
  openInterest?: number | null;
  strikePrice: number;
  expirationDate: string;
  daysToExpiration: number;
  expirationType?: string | null;
  multiplier?: number | null;
  settlementType?: string | null;
  inTheMoney: boolean;
}

/**
 * Schwab Market Data and Trading API client.
 *
 * @example
 * ```typescript
 * import { SchwabClient } from '@huskly/schwab-client';
 *
 * const client = new SchwabClient('your-access-token');
 * const quotes = await client.getQuotes(['AAPL', 'GOOGL']);
 * ```
 */
export class SchwabClient {
  /**
   * Creates a new SchwabClient instance.
   * @param accessToken - A valid Schwab API access token
   */
  constructor(private readonly accessToken: string) {
    if (!accessToken) {
      throw new Error("Access token is required");
    }
  }

  today(): Date {
    return new Date();
  }

  private encodeSymbol(symbol: string): string {
    return encodeURIComponent(symbol).replaceAll(".", "%2E");
  }

  async getRiskFreeRate(_date: Date): Promise<number> {
    // Use the CBOE 13-week Treasury Bill yield ($IRX) as the risk-free proxy.
    const quotes = await this.getQuotes(["$IRX"]);
    const irxQuote =
      quotes.$IRX ??
      quotes.IRX ??
      quotes["$IRX.X"] ??
      (Object.keys(quotes).length === 1 ? Object.values(quotes)[0] : undefined);
    const ratePercent = irxQuote?.quote.mark ?? irxQuote?.quote.lastPrice;

    if (ratePercent === undefined || Number.isNaN(ratePercent)) {
      throw new Error("Unable to fetch risk-free rate from $IRX quote data");
    }

    return ratePercent / 100;
  }

  async getQuotes(
    symbols: string[],
  ): Promise<Record<string, SchwabQuoteResponse | undefined>> {
    const symbolsStr = symbols
      .map((symbol) => this.encodeSymbol(symbol))
      .join(",");
    return await this.makeApiRequest<
      Record<string, SchwabQuoteResponse | undefined>
    >(`/marketdata/v1/quotes?symbols=${symbolsStr}`);
  }

  async getPriceHistory({
    symbol,
    days,
    startDate,
    endDate = Date.now(),
  }: {
    symbol: string;
    days?: number;
    startDate?: number;
    endDate?: number;
  }): Promise<PriceHistoryResponse["candles"]> {
    // If days is not provided but startDate and endDate are, calculate days from the date range
    const effectiveDays =
      days ?? (startDate ? differenceInDays(endDate, startDate) : 30);
    // For requests > 132 trading days (~6 months), use periodType "year"
    // Otherwise use periodType "month" with appropriate period
    const useYear = effectiveDays > 132;
    const periodType = useYear ? "year" : "month";
    const period = useYear
      ? 1
      : effectiveDays <= 22
        ? 1
        : effectiveDays <= 44
          ? 2
          : effectiveDays <= 66
            ? 3
            : 6;
    const params = new URLSearchParams({
      symbol,
      periodType,
      period: String(period),
      frequencyType: "daily",
      frequency: "1",
      endDate: String(endDate),
    });
    if (startDate) {
      params.append("startDate", String(startDate));
    }
    const data = await this.makeApiRequest<PriceHistoryResponse>(
      `/marketdata/v1/pricehistory?${params.toString()}`,
    );

    if (data.empty) {
      return [];
    }

    return data.candles.sort((a, b) => a.datetime - b.datetime);
  }

  async getVixLevel(): Promise<number | undefined> {
    const quotes = await this.getQuotes(["$VIX"]);
    const vixQuote = quotes.$VIX;
    return vixQuote?.quote.mark ?? vixQuote?.quote.lastPrice;
  }

  // fromDate and toDate are in "YYYY-MM-DD" format
  async getAvailableExpiries(
    symbol: string,
    contractType: "PUT" | "CALL",
    fromDate: string,
    toDate: string,
  ): Promise<Date[]> {
    const data = await this.makeApiRequest<SchwabOptionChainResponse>(
      `/marketdata/v1/chains?symbol=${this.encodeSymbol(
        symbol,
      )}&contractType=${contractType}&fromDate=${fromDate}&toDate=${toDate}`,
    );

    const expDateMap =
      contractType === "PUT" ? data.putExpDateMap : data.callExpDateMap;

    if (!expDateMap) {
      return [];
    }

    const expiries = Object.keys(expDateMap).map((key) => {
      // Key format is "2024-01-19:30" (date:DTE)
      const dateStr = key.split(":")[0] ?? key;
      return parse(dateStr, "yyyy-MM-dd", new Date());
    });

    return expiries.sort((a, b) => a.getTime() - b.getTime());
  }

  async getOptionChain(symbol: string, expiry: Date): Promise<OptionQuote[]> {
    const expiryStr = format(expiry, "yyyy-MM-dd");
    const data = await this.makeApiRequest<SchwabOptionChainResponse>(
      `/marketdata/v1/chains?symbol=${this.encodeSymbol(
        symbol,
      )}&fromDate=${expiryStr}&toDate=${expiryStr}`,
    );

    const options: OptionQuote[] = [];

    const processExpDateMap = (
      expDateMap:
        | Record<
            string,
            Record<string, SchwabOptionContract[] | undefined> | undefined
          >
        | undefined,
      isCall: boolean,
    ) => {
      if (!expDateMap) return;

      for (const dateKey of Object.keys(expDateMap)) {
        const strikeMap = expDateMap[dateKey];
        if (!strikeMap) continue;
        for (const strikeKey of Object.keys(strikeMap)) {
          const contracts = strikeMap[strikeKey];
          if (!contracts) continue;
          for (const contract of contracts) {
            const expirationDate = new Date(contract.expirationDate);
            options.push({
              symbol: contract.symbol,
              expiry: expirationDate,
              strike: contract.strikePrice,
              isCall,
              bid: contract.bid > 0 ? contract.bid : null,
              ask: contract.ask > 0 ? contract.ask : null,
              mid: contract.mark,
              delta: contract.delta,
              volume: contract.totalVolume ?? null,
              openInterest: contract.openInterest ?? null,
              quoteTime: epochMillis(contract.quoteTimeInLong),
              tradeTime: epochMillis(contract.tradeTimeInLong),
              delayed: data.isDelayed ?? null,
            });
          }
        }
      }
    };

    processExpDateMap(data.callExpDateMap, true);
    processExpDateMap(data.putExpDateMap, false);

    return options;
  }

  async getOptionQuote(args: {
    symbol: string;
    expiry: Date;
    strike: number;
    type: "call" | "put";
  }): Promise<OptionQuote | null> {
    const { symbol, expiry, strike, type } = args;
    const isCall = type === "call";
    const chain = await this.getOptionChain(symbol, expiry);
    const match = chain.find((o) => o.strike === strike && o.isCall === isCall);
    return match ?? null;
  }

  /**
   * Read one exact option contract's raw broker evidence from the chain.
   *
   * This is a fresh, read-only lookup. It requires an exact broker option
   * symbol and validates every requested identity field before it returns.
   * A missing exact match and an ambiguous identity are refused distinctly.
   *
   * Fields are raw Schwab evidence: optional fields are `null` when the broker
   * did not supply them, and `settlementType` is a broker classification that
   * does not by itself state physical-versus-cash deliverability. No value is
   * inferred from OSI text, root, multiplier, settlement type, or absence.
   */
  async getOptionContractEvidence(args: {
    symbol: string;
    expiry: Date;
    strike: number;
    type: "call" | "put";
    optionSymbol: string;
  }): Promise<SchwabOptionContractEvidence> {
    const { symbol, expiry, strike, type, optionSymbol } = args;
    const contractType = type === "call" ? "CALL" : "PUT";
    const expiryStr = format(expiry, "yyyy-MM-dd");

    // The `satisfies` keeps this a plain string map: no-deprecated reports a
    // false positive on keys that collide with a deprecated String member
    // (strike) via URLSearchParams' union init type.
    // https://github.com/typescript-eslint/typescript-eslint/issues/13134
    const params = new URLSearchParams({
      symbol,
      contractType,
      strike: String(strike),
      fromDate: expiryStr,
      toDate: expiryStr,
      strategy: "SINGLE",
      includeUnderlyingQuote: "true",
    } satisfies Record<string, string>);
    const data = await this.makeApiRequest<SchwabOptionChainResponse>(
      `/marketdata/v1/chains?${params.toString()}`,
    );

    if (
      typeof data.symbol !== "string" ||
      data.symbol.toUpperCase() !== symbol.toUpperCase()
    ) {
      throw new Error(
        `Missing or mismatched Schwab option chain identity: requested ${symbol}, received ${
          data.symbol ?? "none"
        }`,
      );
    }

    const expDateMap =
      contractType === "PUT" ? data.putExpDateMap : data.callExpDateMap;

    // Read only the requested right's map. Do not trust map keys; match the
    // returned contract fields directly.
    const rows: SchwabOptionContract[] = [];
    for (const strikeMap of Object.values(expDateMap ?? {})) {
      for (const contracts of Object.values(strikeMap ?? {})) {
        for (const contract of contracts ?? []) {
          rows.push(contract);
        }
      }
    }

    const matches = rows.filter(
      (contract) =>
        contract.symbol === optionSymbol &&
        contract.putCall === contractType &&
        contract.strikePrice === strike &&
        contract.expirationDate.slice(0, 10) === expiryStr,
    );

    if (matches.length === 0) {
      throw new Error(
        `No exact Schwab option contract matched ${optionSymbol}`,
      );
    }
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous Schwab option contract identity for ${optionSymbol}`,
      );
    }

    const contract = matches[0];

    const orNull = <T>(value: T | null | undefined): T | null => value ?? null;

    const deliverables: SchwabOptionDeliverableEvidence[] | null =
      contract.optionDeliverablesList == null
        ? null
        : contract.optionDeliverablesList.map((deliverable) => ({
            symbol: deliverable.symbol,
            assetType: deliverable.assetType,
            deliverableUnits: deliverable.deliverableUnits,
            currencyType: orNull(deliverable.currencyType),
          }));

    return {
      chainSymbol: data.symbol,
      underlyingSymbol: orNull(data.underlying?.symbol),
      underlyingIsIndex: orNull(data.isIndex),
      optionSymbol: contract.symbol,
      optionRoot: orNull(contract.optionRoot),
      putCall: contract.putCall,
      strikePrice: contract.strikePrice,
      expirationDate: contract.expirationDate,
      isIndexOption: orNull(contract.isIndexOption),
      isNonStandard: orNull(contract.isNonStandard),
      isMini: orNull(contract.isMini),
      optionDeliverablesList: deliverables,
      multiplier: orNull(contract.multiplier),
      settlementType: orNull(contract.settlementType),
      expirationType: orNull(contract.expirationType),
      deliverableNote: orNull(contract.deliverableNote),
      quoteTimeInLong: orNull(contract.quoteTimeInLong),
      tradeTimeInLong: orNull(contract.tradeTimeInLong),
      isDelayed: orNull(data.isDelayed),
    };
  }

  async getAccountEquity(): Promise<number> {
    // This assumes there is exactly one account connected, which is the one we want.
    const accounts = await this.makeApiRequest<SchwabAccount[]>(
      "/trader/v1/accounts?fields=positions",
    );
    if (accounts.length === 0) {
      throw new Error("No Schwab account found");
    }
    return accounts[0].securitiesAccount.currentBalances.liquidationValue;
  }

  async getAccountBalances(): Promise<SchwabCurrentBalances> {
    const accounts = await this.makeApiRequest<SchwabAccount[]>(
      "/trader/v1/accounts?fields=positions",
    );
    if (accounts.length === 0) {
      throw new Error("No Schwab account found");
    }
    return accounts[0].securitiesAccount.currentBalances;
  }

  /**
   * Read one account's raw settlement evidence in a single observation.
   *
   * This reads the same accounts endpoint as `getAccountBalances()` and picks
   * the same account (`accounts[0]`), but keeps the envelope so the account
   * identity travels with the balances.
   *
   * Every figure is attributed to the block it came from and the two blocks
   * mean different things: `initialBalances` is the START-OF-DAY snapshot,
   * while `currentBalances` is the LIVE block. Both carry cash. The consumer
   * must never confuse them - an `initial` cash figure does not move intraday.
   *
   * Fields are raw Schwab evidence, read defensively off the raw objects:
   * a present finite `number` is kept; absent, `null`, non-finite, or wrongly
   * typed values become `null`. `isInCall` is the one exception: the live
   * payload sends a boolean, so a boolean is kept and a finite number is
   * normalized (0 -> false, anything else -> true). Nothing throws for a
   * missing field, nothing is inferred from an adjacent field, and nothing is
   * defaulted - in particular `currency` is never assumed to be "USD". Schwab
   * sends no currency today, so `currency` is `null` in practice.
   *
   * Observed on a real Schwab MARGIN account (read-only probe): `accountType`
   * is stated ("MARGIN"); `initialBalances` had no `unsettledCash` even though
   * the published schema lists it; `isInCall` was a boolean; `currentBalances`
   * carried live `cashBalance`, `moneyMarketFund`, `pendingDeposits`,
   * `cashReceipts`, `accruedInterest`, `liquidationValue`, `longMarketValue`,
   * `shortMarketValue`, `savings`, and `intradayBuyingPowerAmount`, but
   * `optionBuyingPower` was absent. One account proves presence, never
   * absence, so every field stays optional.
   *
   * The payload carries no timestamp, so `observedAtEpochMillis` is minted from
   * the client clock seam `today()`. The `present*BalanceFieldNames` lists
   * report the key names present on each raw block, sorted, never their values.
   */
  async getAccountSettlementEvidence(): Promise<SchwabAccountSettlementEvidence> {
    const accounts = await this.makeApiRequest<SchwabAccount[]>(
      "/trader/v1/accounts?fields=positions",
    );
    if (accounts.length === 0) {
      throw new Error("No Schwab account found");
    }

    const securitiesAccount = accounts[0].securitiesAccount;
    // The transport blind-casts the response, so undeclared keys and whole
    // undeclared blocks may or may not arrive at runtime. Read them off the raw
    // objects instead of the types.
    const rawAccount = securitiesAccount as unknown as Record<string, unknown>;
    const blockOrEmpty = (value: unknown): Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const rawInitial = blockOrEmpty(rawAccount.initialBalances);
    const rawCurrent = blockOrEmpty(rawAccount.currentBalances);
    const rawProjected = blockOrEmpty(rawAccount.projectedBalances);

    const numberOrNull = (value: unknown): number | null =>
      typeof value === "number" && Number.isFinite(value) ? value : null;
    const stringOrNull = (value: unknown): string | null =>
      typeof value === "string" ? value : null;
    // The live payload sends `isInCall` as a boolean; the published schema
    // calls it a number. Keep a boolean, normalize a finite number, refuse the
    // rest.
    const inCallOrNull = (value: unknown): boolean | null => {
      if (typeof value === "boolean") {
        return value;
      }
      if (typeof value === "number" && Number.isFinite(value)) {
        return value !== 0;
      }
      return null;
    };

    return {
      accountNumber: securitiesAccount.accountNumber,
      accountType: stringOrNull(rawAccount.type),
      currency: stringOrNull(rawAccount.currency ?? rawCurrent.currency),
      observedAtEpochMillis: this.today().getTime(),
      // Start-of-day snapshot. NOT live.
      initial: {
        cashBalance: numberOrNull(rawInitial.cashBalance),
        cashAvailableForTrading: numberOrNull(
          rawInitial.cashAvailableForTrading,
        ),
        unsettledCash: numberOrNull(rawInitial.unsettledCash),
        totalCash: numberOrNull(rawInitial.totalCash),
        moneyMarketFund: numberOrNull(rawInitial.moneyMarketFund),
        pendingDeposits: numberOrNull(rawInitial.pendingDeposits),
        marginBalance: numberOrNull(rawInitial.marginBalance),
        longMarginValue: numberOrNull(rawInitial.longMarginValue),
        isInCall: inCallOrNull(rawInitial.isInCall),
        maintenanceCall: numberOrNull(rawInitial.maintenanceCall),
        accountValue: numberOrNull(rawInitial.accountValue),
      },
      // Live block. It does carry cash on a real account.
      current: {
        cashBalance: numberOrNull(rawCurrent.cashBalance),
        moneyMarketFund: numberOrNull(rawCurrent.moneyMarketFund),
        pendingDeposits: numberOrNull(rawCurrent.pendingDeposits),
        totalCash: numberOrNull(rawCurrent.totalCash),
        availableFunds: numberOrNull(rawCurrent.availableFunds),
        optionBuyingPower: numberOrNull(rawCurrent.optionBuyingPower),
        marginBalance: numberOrNull(rawCurrent.marginBalance),
        longMarginValue: numberOrNull(rawCurrent.longMarginValue),
        maintenanceCall: numberOrNull(rawCurrent.maintenanceCall),
        isInCall: inCallOrNull(rawCurrent.isInCall),
        equity: numberOrNull(rawCurrent.equity),
        liquidationValue: numberOrNull(rawCurrent.liquidationValue),
      },
      presentInitialBalanceFieldNames: Object.keys(rawInitial).sort(),
      presentCurrentBalanceFieldNames: Object.keys(rawCurrent).sort(),
      presentProjectedBalanceFieldNames: Object.keys(rawProjected).sort(),
    };
  }

  async getPositions(symbol?: string): Promise<SchwabPosition[]> {
    const accounts = await this.makeApiRequest<SchwabAccount[]>(
      "/trader/v1/accounts?fields=positions",
    );

    const allPositions: SchwabPosition[] = [];
    for (const account of accounts) {
      allPositions.push(...account.securitiesAccount.positions);
    }

    if (symbol) {
      const upperSymbol = symbol.toUpperCase();
      return allPositions.filter((pos) => {
        const posSymbol = pos.instrument.symbol.toUpperCase();
        const underlying = pos.instrument.underlyingSymbol?.toUpperCase();
        return posSymbol.startsWith(upperSymbol) || underlying === upperSymbol;
      });
    }

    return allPositions;
  }

  async getPutCreditSpreads(symbol: string): Promise<PutCreditSpread[]> {
    const accounts = await this.makeApiRequest<SchwabAccount[]>(
      "/trader/v1/accounts?fields=positions",
    );

    const spreads: PutCreditSpread[] = [];

    for (const account of accounts) {
      const positions = account.securitiesAccount.positions;
      const optionPositions = positions.filter(
        (pos) =>
          pos.instrument.assetType === "OPTION" &&
          pos.instrument.underlyingSymbol === symbol,
      );

      // Group by expiry to find spreads
      const byExpiry = new Map<string, SchwabPosition[]>();
      for (const pos of optionPositions) {
        const optionSymbol = pos.instrument.symbol;
        // Parse option symbol format: SPX   241220P05900000
        // Symbol structure: underlying + expiry (YYMMDD) + P/C + strike
        const match = /^(\w+)\s*(\d{6})([PC])(\d+)$/.exec(optionSymbol);
        if (!match) continue;

        const expiryKey = match[2];
        if (!expiryKey) continue;
        const existing = byExpiry.get(expiryKey) ?? [];
        existing.push(pos);
        byExpiry.set(expiryKey, existing);
      }

      // Find put spreads (short put + long put at lower strike)
      for (const [expiryKey, expiryPositions] of byExpiry) {
        const puts = expiryPositions.filter((p) =>
          p.instrument.symbol.includes("P"),
        );

        const shortPuts = puts.filter((p) => p.shortQuantity > 0);
        const longPuts = puts.filter((p) => p.longQuantity > 0);

        for (const shortPut of shortPuts) {
          const shortMatch = /(\d{6})P(\d+)$/.exec(shortPut.instrument.symbol);
          if (!shortMatch?.[2]) continue;
          const shortStrike = parseInt(shortMatch[2]) / 1000;

          // Find corresponding long put at lower strike
          for (const longPut of longPuts) {
            const longMatch = /(\d{6})P(\d+)$/.exec(longPut.instrument.symbol);
            if (!longMatch?.[2]) continue;
            const longStrike = parseInt(longMatch[2]) / 1000;

            if (longStrike < shortStrike) {
              const quantity = Math.min(
                shortPut.shortQuantity,
                longPut.longQuantity,
              );
              const width = shortStrike - longStrike;
              const credit = shortPut.averagePrice - longPut.averagePrice;

              // Parse expiry date from YYMMDD format
              const year = 2000 + parseInt(expiryKey.slice(0, 2));
              const month = parseInt(expiryKey.slice(2, 4)) - 1;
              const day = parseInt(expiryKey.slice(4, 6));
              const expiry = new Date(year, month, day);

              spreads.push({
                underlying: symbol,
                expiry,
                shortStrike,
                longStrike,
                credit,
                quantity,
                theoreticalMaxLossPts: width - credit,
              });
            }
          }
        }
      }
    }

    return spreads;
  }

  async fetchAccountNumbers(): Promise<
    { accountNumber: string; hashValue: string }[]
  > {
    const accountNumbers = await this.makeApiRequest<
      { accountNumber: string; hashValue: string }[]
    >("/trader/v1/accounts/accountNumbers");
    return accountNumbers;
  }

  async fetchTransactionHistory(
    startDate: Date = startOfYear(this.today()),
    endDate: Date = this.today(),
  ): Promise<SchwabAccountTransactionHistory[]> {
    const accountHashes = await this.fetchAccountNumbers();
    const histories = await Promise.all(
      accountHashes.map(({ hashValue }) =>
        this.fetchAccountTransactionHistory(hashValue, startDate, endDate),
      ),
    );
    return accountHashes.map((account, index) => ({
      accountNumber: account.accountNumber,
      transactions: histories[index] ?? [],
    }));
  }

  /**
   * One bounded account-wide read with all documented transaction categories.
   * Raw fields preserve currency and correction evidence without interpreting it.
   * No retries, account discovery, or order mutations occur here.
   */
  async getAccountTransactionEvidence(
    input: SchwabTransactionEvidenceRequest,
  ): Promise<SchwabAccountTransactionEvidence> {
    const endpoint = transactionEvidencePath(input, this.today());
    // Capture the request before awaiting. Caller mutation cannot change the envelope.
    const requestedAccountHash = input.accountHash;
    const requestedStart = input.startDate.toISOString();
    const requestedEnd = input.endDate.toISOString();
    const deadline = AbortSignal.timeout(30_000);
    const signal =
      input.signal === undefined
        ? deadline
        : AbortSignal.any([input.signal, deadline]);
    let raw: unknown;
    try {
      signal.throwIfAborted();
      raw = await this.makeApiRequest<unknown>(endpoint, {
        signal,
        redirect: "error",
      });
    } catch (error) {
      // The ordinary request error contains the private account URL. Do not expose it here.
      if (signal.aborted)
        throw new DOMException(
          "Transaction evidence read aborted",
          "AbortError",
        );
      if (
        error instanceof Error &&
        error.message ===
          "Unauthorized - access token may be expired or invalid"
      ) {
        // eslint-disable-next-line preserve-caught-error -- A cause can expose private request data.
        throw new Error(
          "Unauthorized - access token may be expired or invalid",
        );
      }
      // eslint-disable-next-line preserve-caught-error -- A cause can expose the account URL or token.
      throw new Error("Schwab transaction evidence request failed");
    }
    return {
      requestedAccountHash,
      requestedStart,
      requestedEnd,
      requestedTypes: SCHWAB_TRANSACTION_EVIDENCE_TYPES,
      observedAtEpochMillis: this.today().getTime(),
      rows: transactionEvidenceRows(raw),
    };
  }

  async fetchAccountTransactionHistory(
    accountHash: string,
    startDate: Date = startOfYear(this.today()),
    endDate: Date = this.today(),
  ): Promise<SchwabTransaction[]> {
    if (!accountHash) {
      throw new Error("Account hash is required to fetch transaction history");
    }
    // Use toISOString() to properly convert local time to UTC with Z suffix
    const formattedStartDate = startDate.toISOString();
    const formattedEndDate = endDate.toISOString();
    return await this.makeApiRequest<SchwabTransaction[]>(
      `/trader/v1/accounts/${accountHash}/transactions?startDate=${formattedStartDate}&endDate=${formattedEndDate}`,
    );
  }

  async fetchOrders(options: {
    fromEnteredTime: Date;
    toEnteredTime: Date;
    maxResults?: number;
    status?: SchwabOrderStatus;
  }): Promise<{ accountNumber: string; orders: SchwabOrder[] }[]> {
    const accountHashes = await this.fetchAccountNumbers();
    const ordersPerAccount = await Promise.all(
      accountHashes.map(({ hashValue }) =>
        this.fetchAccountOrders(hashValue, options),
      ),
    );
    return accountHashes.map((account, index) => ({
      accountNumber: account.accountNumber,
      orders: ordersPerAccount[index] ?? [],
    }));
  }

  async fetchAccountOrders(
    accountHash: string,
    options: {
      fromEnteredTime: Date;
      toEnteredTime: Date;
      maxResults?: number;
      status?: SchwabOrderStatus;
    },
  ): Promise<SchwabOrder[]> {
    if (!accountHash) {
      throw new Error("Account hash is required to fetch orders");
    }
    // Use toISOString() to properly convert local time to UTC with Z suffix
    const formattedFromTime = options.fromEnteredTime.toISOString();
    const formattedToTime = options.toEnteredTime.toISOString();
    const params = new URLSearchParams({
      fromEnteredTime: formattedFromTime,
      toEnteredTime: formattedToTime,
    });
    if (options.maxResults) {
      params.append("maxResults", String(options.maxResults));
    }
    if (options.status) {
      params.append("status", options.status);
    }
    return await this.makeApiRequest<SchwabOrder[]>(
      `/trader/v1/accounts/${accountHash}/orders?${params.toString()}`,
    );
  }

  /** Read one exact order for a specific account by its broker order ID. */
  async fetchAccountOrder(
    accountHash: string,
    orderId: string,
  ): Promise<SchwabOrder> {
    if (!accountHash) {
      throw new Error("Account hash is required to fetch an order");
    }
    if (!orderId) {
      throw new Error("Order id is required to fetch an order");
    }
    return await this.makeApiRequest<SchwabOrder>(
      `/trader/v1/accounts/${encodeURIComponent(accountHash)}/orders/${encodeURIComponent(orderId)}`,
    );
  }

  /**
   * Place an order for a specific account.
   * Returns the order ID from the Location header on success.
   */
  async placeOrder(
    accountHash: string,
    order: SchwabOrderRequest,
  ): Promise<{ orderId: string }> {
    if (!accountHash) {
      throw new Error("Account hash is required to place an order");
    }
    const url = `${SCHWAB_API_BASE_URL}/trader/v1/accounts/${accountHash}/orders`;

    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(order),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(
        `Failed to place order: ${String(response.status)} ${
          response.statusText
        } - ${errorBody}`,
      );
    }

    // Schwab returns 201 Created with Location header containing the order URL
    const locationHeader = response.headers.get("Location");
    const orderId = locationHeader?.split("/").pop() ?? "unknown";

    return { orderId };
  }

  /**
   * Cancel a working order for a specific account.
   *
   * Schwab responds with an empty body on success. The cancel is asynchronous:
   * the order transitions WORKING -> PENDING_CANCEL -> CANCELED (and can still
   * fill before the cancel takes effect), so callers must poll
   * {@link fetchAccountOrders} to confirm the terminal status rather than assume
   * cancellation completed.
   */
  async cancelOrder(accountHash: string, orderId: string): Promise<void> {
    if (!accountHash) {
      throw new Error("Account hash is required to cancel an order");
    }
    if (!orderId) {
      throw new Error("Order id is required to cancel an order");
    }
    const url = `${SCHWAB_API_BASE_URL}/trader/v1/accounts/${accountHash}/orders/${orderId}`;

    const response = await fetch(url, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
      },
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(
        `Failed to cancel order ${orderId}: ${String(response.status)} ${
          response.statusText
        } - ${errorBody}`,
      );
    }
  }

  async getUserPreference(): Promise<SchwabUserPreference> {
    return await this.makeApiRequest<SchwabUserPreference>(
      "/trader/v1/userPreference",
    );
  }

  /**
   * Search for instruments by symbol or description.
   * @param symbol - The search term (symbol or description fragment)
   * @param projection - The type of search to perform
   * @returns Array of matching instruments
   */
  async searchInstruments(
    symbol: string,
    projection: SchwabInstrumentSearchProjection,
  ): Promise<SchwabInstrumentResponse[]> {
    const params = new URLSearchParams({
      symbol: symbol,
      projection: projection,
    });
    const response = await this.makeApiRequest<{
      instruments?: Record<string, SchwabInstrumentResponse>;
    }>(`/marketdata/v1/instruments?${params.toString()}`);
    // The API returns instruments as an object keyed by symbol, convert to array
    return Object.values(response.instruments ?? {});
  }

  /**
   * Get top 10 movers for a specific index.
   * @param symbolId - Index symbol ($DJI, $COMPX, $SPX, NYSE, NASDAQ, etc.)
   * @param sort - Sort by VOLUME, TRADES, PERCENT_CHANGE_UP, or PERCENT_CHANGE_DOWN
   * @param frequency - Frequency in minutes (0, 1, 5, 10, 30, 60). Default is 0.
   * @returns List of top movers
   */
  async getMovers(
    symbolId: SchwabMoversIndexSymbol,
    sort?: SchwabMoversSort,
    frequency?: SchwabMoversFrequency,
  ): Promise<SchwabMoversResponse> {
    const params = new URLSearchParams();
    if (sort) {
      params.append("sort", sort);
    }
    if (frequency !== undefined) {
      params.append("frequency", String(frequency));
    }
    const queryString = params.toString();
    const url = `/marketdata/v1/movers/${encodeURIComponent(symbolId)}${
      queryString ? `?${queryString}` : ""
    }`;
    return await this.makeApiRequest<SchwabMoversResponse>(url);
  }

  private headersToRecord(
    headers: RequestInit["headers"],
  ): Record<string, string> {
    const result: Record<string, string> = {};
    if (!headers) return result;

    if (headers instanceof Headers) {
      headers.forEach((value, key) => {
        result[key] = value;
      });
    } else if (Array.isArray(headers)) {
      for (const [k, v] of headers) {
        if (k && v) {
          result[k] = v;
        }
      }
    } else {
      Object.assign(result, headers);
    }
    return result;
  }

  private async makeApiRequest<T>(
    endpoint: string,
    options: RequestInit = {},
  ): Promise<T> {
    const existingHeaders = this.headersToRecord(options.headers);
    const normalizedEndpoint = endpoint.startsWith("/")
      ? endpoint.slice(1)
      : endpoint;
    const url = `${SCHWAB_API_BASE_URL}/${normalizedEndpoint}`;

    const response = await fetch(url, {
      ...options,
      headers: {
        ...existingHeaders,
        Authorization: `Bearer ${this.accessToken}`,
      },
    });

    if (!response.ok) {
      if (response.status === 401) {
        throw new Error(
          "Unauthorized - access token may be expired or invalid",
        );
      }
      throw new Error(`Failed to fetch ${endpoint}: ${response.statusText}`);
    }
    return (await response.json()) as T;
  }
}
