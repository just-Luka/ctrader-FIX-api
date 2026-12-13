import type { FixField, FixMessage } from '../codec/message.js';
import { MsgType, Tag } from '../codec/tags.js';
import { CTraderFixError, FixMarketDataRejectError } from '../errors.js';
import { FixClient, type ClientOptions } from './client.js';
import { parseIncremental, parseSnapshot, sortBook, symbolIdOf, type SnapshotEntry } from './mapping.js';
import type { DepthEntry, DepthEvent, SpotEvent } from './types.js';

type SpotHandler = (spot: SpotEvent) => void;
type DepthHandler = (depth: DepthEvent) => void;

interface Subscription<H> {
  mdReqId: string;
  symbolId: number;
  handler: H;
  /** False until the first market data for the symbol has arrived. */
  confirmed: boolean;
}

/** Stops a subscription. Resolves once the unsubscribe request is written; the server sends no answer to it. */
export type Unsubscribe = () => Promise<void>;

/**
 * The price connection (TargetSubID `QUOTE`): symbols, spot prices and depth
 * of market.
 *
 * ```ts
 * const quotes = await QuoteClient.connect({ host, senderCompId, password });
 * const stop = await quotes.subscribeSpots(1, spot => console.log(spot.bid, spot.ask));
 * await stop();
 * await quotes.close();
 * ```
 */
export class QuoteClient extends FixClient {
  private readonly spots = new Map<number, Subscription<SpotHandler>>();
  private readonly depths = new Map<number, Subscription<DepthHandler>>();
  private readonly books = new Map<number, Map<string, DepthEntry>>();

  private constructor(options: ClientOptions) {
    super('QUOTE', options);
  }

  /** Connects to the price connection and logs on. */
  static async connect(options: ClientOptions): Promise<QuoteClient> {
    const client = new QuoteClient(options);
    await client.open();
    return client;
  }

  /**
   * Subscribes to the best bid and ask of one or more symbols. Resolves, with
   * a function that unsubscribes, once the first price of every symbol has
   * arrived. Rejects with `FixMarketDataRejectError` when the server refuses
   * a symbol, in which case nothing stays subscribed.
   */
  subscribeSpots(symbolIds: number | readonly number[], handler: SpotHandler): Promise<Unsubscribe> {
    return this.subscribe(this.spots, false, symbolIds, handler);
  }

  /**
   * Subscribes to the depth of market of one or more symbols. The handler
   * receives the whole book, sorted, after every snapshot and update.
   */
  subscribeDepth(symbolIds: number | readonly number[], handler: DepthHandler): Promise<Unsubscribe> {
    return this.subscribe(this.depths, true, symbolIds, handler);
  }

  // ---------------------------------------------------------------------------

  private async subscribe<H>(
    table: Map<number, Subscription<H>>,
    depth: boolean,
    symbolIds: number | readonly number[],
    handler: H,
  ): Promise<Unsubscribe> {
    const ids = [...new Set(typeof symbolIds === 'number' ? [symbolIds] : symbolIds)];
    if (typeof handler !== 'function') throw new CTraderFixError('A handler function is required');
    if (ids.length === 0) throw new CTraderFixError('At least one symbol id is required');
    for (const id of ids) {
      symbolIdOf(String(id));
      if (table.has(id)) {
        throw new CTraderFixError(`Symbol ${id} already has a ${depth ? 'depth' : 'spot'} subscription on this client`);
      }
    }
    const unsubscribe: Unsubscribe = async () => {
      for (const id of ids) this.unsubscribeOne(table, depth, id);
    };
    const results = await Promise.allSettled(ids.map(id => this.subscribeOne(table, depth, id, handler)));
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed !== undefined) {
      await unsubscribe();
      throw failed.reason;
    }
    return unsubscribe;
  }

  private subscribeOne<H>(
    table: Map<number, Subscription<H>>,
    depth: boolean,
    symbolId: number,
    handler: H,
  ): Promise<void> {
    const mdReqId = this.nextId();
    const subscription: Subscription<H> = { mdReqId, symbolId, handler, confirmed: false };
    table.set(symbolId, subscription);
    return this.request<void>({
      key: `md:${mdReqId}`,
      refId: mdReqId,
      label: 'MarketDataRequest',
      changesState: false,
      msgType: MsgType.MarketDataRequest,
      body: marketDataRequest(mdReqId, '1', depth, symbolId),
    }).catch((error: unknown) => {
      if (table.get(symbolId) === subscription) {
        // No data and no reject: the server may still have subscribed us.
        // Tell it to stop, so that no stream is left running unseen.
        const answered = error instanceof FixMarketDataRejectError;
        if (answered) table.delete(symbolId);
        else this.unsubscribeOne(table, depth, symbolId);
        if (depth) this.books.delete(symbolId);
      }
      throw error;
    });
  }

  private unsubscribeOne<H>(table: Map<number, Subscription<H>>, depth: boolean, symbolId: number): void {
    const subscription = table.get(symbolId);
    if (subscription === undefined) return;
    table.delete(symbolId);
    if (depth) this.books.delete(symbolId);
    try {
      // The same MDReqID as the subscription, as the Rules of Engagement ask.
      this.connection.send(
        MsgType.MarketDataRequest,
        marketDataRequest(subscription.mdReqId, '2', depth, symbolId),
      );
    } catch {
      // Not logged on: the server dropped the subscription with the session.
    }
  }

  protected override handleMessage(message: FixMessage): boolean {
    switch (message.msgType) {
      case MsgType.MarketDataSnapshot:
        this.handleSnapshot(message);
        return true;
      case MsgType.MarketDataIncrementalRefresh:
        this.handleIncremental(message);
        return true;
      case MsgType.MarketDataRequestReject: {
        const mdReqId = message.get(Tag.MDReqID) ?? '';
        const error = new FixMarketDataRejectError(mdReqId, message.get(Tag.MDReqRejReason), message.get(Tag.Text));
        if (!this.rejectPending(`md:${mdReqId}`, error)) {
          // A reject for a subscription renewed after a reconnect, or for nothing we know.
          for (const table of [this.spots, this.depths] as Array<Map<number, Subscription<unknown>>>) {
            for (const [symbolId, subscription] of table) {
              if (subscription.mdReqId === mdReqId) table.delete(symbolId);
            }
          }
          this.emitError(error);
        }
        return true;
      }
      default:
        return false;
    }
  }

  private handleSnapshot(message: FixMessage): void {
    const { symbolId, entries } = parseSnapshot(message);
    const spot = this.spots.get(symbolId);
    const depth = this.depths.get(symbolId);
    // The examples in the documentation carry no MDReqID on a snapshot, so the
    // symbol decides who gets it. With both kinds subscribed, a depth snapshot
    // is the one whose entries have ids.
    const hasIds = entries.some(entry => entry.id !== undefined);
    const forDepth = depth !== undefined && (spot === undefined || hasIds || entries.length === 0);
    const forSpot = spot !== undefined && (depth === undefined || !hasIds);
    if (forSpot) {
      this.confirm(spot);
      const event: SpotEvent = { symbolId, raw: message };
      const bid = entries.find(entry => entry.side === 'BID');
      const ask = entries.find(entry => entry.side === 'ASK');
      if (bid !== undefined) event.bid = bid.price;
      if (ask !== undefined) event.ask = ask.price;
      const sendingTime = message.get(Tag.SendingTime);
      if (sendingTime !== undefined) event.sendingTime = sendingTime;
      this.safely(() => spot.handler(event));
    }
    if (forDepth) {
      this.confirm(depth);
      const book = new Map<string, DepthEntry>();
      entries.forEach((entry, index) => {
        const id = entry.id ?? `${entry.side}:${index}`;
        book.set(id, { id, side: entry.side, price: entry.price, size: sizeOf(entry) });
      });
      this.books.set(symbolId, book);
      this.emitDepth(depth, book, true, message);
    }
  }

  private handleIncremental(message: FixMessage): void {
    const touched = new Set<number>();
    for (const change of parseIncremental(message)) {
      const subscription = this.depths.get(change.symbolId);
      if (subscription === undefined) continue;
      let book = this.books.get(change.symbolId);
      if (book === undefined) {
        book = new Map();
        this.books.set(change.symbolId, book);
      }
      if (change.action === 'DELETE') book.delete(change.id);
      else book.set(change.entry.id, change.entry);
      touched.add(change.symbolId);
    }
    for (const symbolId of touched) {
      const subscription = this.depths.get(symbolId)!;
      this.confirm(subscription);
      this.emitDepth(subscription, this.books.get(symbolId)!, false, message);
    }
  }

  private emitDepth(
    subscription: Subscription<DepthHandler>,
    book: Map<string, DepthEntry>,
    snapshot: boolean,
    message: FixMessage,
  ): void {
    const { bids, asks } = sortBook(book.values());
    const event: DepthEvent = { symbolId: subscription.symbolId, bids, asks, snapshot, raw: message };
    const sendingTime = message.get(Tag.SendingTime);
    if (sendingTime !== undefined) event.sendingTime = sendingTime;
    this.safely(() => subscription.handler(event));
  }

  /** The first data for a subscription is the answer its request was waiting for. */
  private confirm(subscription: Subscription<unknown>): void {
    if (subscription.confirmed) return;
    subscription.confirmed = true;
    this.resolvePending(`md:${subscription.mdReqId}`, undefined);
  }

  protected override onSessionEnded(): void {
    // The server cancels all streams when a session ends.
    this.books.clear();
  }

  /** After a reconnect the server knows no subscriptions: ask for each one again. */
  protected override onSessionRestored(): void {
    const renew = <H>(table: Map<number, Subscription<H>>, depth: boolean): void => {
      for (const subscription of table.values()) {
        subscription.mdReqId = this.nextId();
        try {
          this.connection.send(
            MsgType.MarketDataRequest,
            marketDataRequest(subscription.mdReqId, '1', depth, subscription.symbolId),
          );
        } catch (error) {
          this.emitError(error as Error);
        }
      }
    };
    renew(this.spots, false);
    renew(this.depths, true);
  }
}

function sizeOf(entry: SnapshotEntry): string {
  return entry.size ?? '0';
}

/**
 * The body of a Market Data Request (35=V), in the order of the Rules of
 * Engagement table. MarketDepth is 1 for spot and 0 for depth; MDUpdateType is
 * always 1 (incremental), the only one supported; both entry types are asked
 * for, as required.
 */
function marketDataRequest(mdReqId: string, requestType: '1' | '2', depth: boolean, symbolId: number): FixField[] {
  return [
    [Tag.MDReqID, mdReqId],
    [Tag.SubscriptionRequestType, requestType],
    [Tag.MarketDepth, depth ? '0' : '1'],
    [Tag.MDUpdateType, '1'],
    [Tag.NoMDEntryTypes, '2'],
    [Tag.MDEntryType, '0'],
    [Tag.MDEntryType, '1'],
    [Tag.NoRelatedSym, '1'],
    [Tag.Symbol, String(symbolId)],
  ];
}
