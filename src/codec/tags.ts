/** Field delimiter of FIX tag=value encoding: the SOH byte. */
export const SOH = 0x01;

/** The only BeginString the cTrader FIX API uses. */
export const BEGIN_STRING = 'FIX.4.4';

/**
 * Tag numbers of the cTrader FIX dialect, as listed in Spotware's Rules of
 * Engagement and its published dictionary (see docs/protocol-notes.md).
 */
export const Tag = {
  AvgPx: 6,
  BeginSeqNo: 7,
  BeginString: 8,
  BodyLength: 9,
  CheckSum: 10,
  ClOrdID: 11,
  CumQty: 14,
  EndSeqNo: 16,
  LastPx: 31,
  LastQty: 32,
  MsgSeqNum: 34,
  MsgType: 35,
  NewSeqNo: 36,
  OrderID: 37,
  OrderQty: 38,
  OrdStatus: 39,
  OrdType: 40,
  OrigClOrdID: 41,
  PossDupFlag: 43,
  Price: 44,
  RefSeqNum: 45,
  SenderCompID: 49,
  SenderSubID: 50,
  SendingTime: 52,
  Side: 54,
  Symbol: 55,
  TargetCompID: 56,
  TargetSubID: 57,
  Text: 58,
  TimeInForce: 59,
  TransactTime: 60,
  EncryptMethod: 98,
  StopPx: 99,
  OrdRejReason: 103,
  HeartBtInt: 108,
  TestReqID: 112,
  OrigSendingTime: 122,
  GapFillFlag: 123,
  ExpireTime: 126,
  ResetSeqNumFlag: 141,
  NoRelatedSym: 146,
  ExecType: 150,
  LeavesQty: 151,
  IssueDate: 225,
  MDReqID: 262,
  SubscriptionRequestType: 263,
  MarketDepth: 264,
  MDUpdateType: 265,
  NoMDEntryTypes: 267,
  NoMDEntries: 268,
  MDEntryType: 269,
  MDEntryPx: 270,
  MDEntrySize: 271,
  MDEntryID: 278,
  MDUpdateAction: 279,
  MDReqRejReason: 281,
  QuoteEntryID: 299,
  SecurityReqID: 320,
  SecurityResponseID: 322,
  EncodedTextLen: 354,
  EncodedText: 355,
  RefTagID: 371,
  RefMsgType: 372,
  SessionRejectReason: 373,
  BusinessRejectRefID: 379,
  BusinessRejectReason: 380,
  CxlRejResponseTo: 434,
  Designation: 494,
  Username: 553,
  Password: 554,
  SecurityListRequestType: 559,
  SecurityRequestResult: 560,
  MassStatusReqID: 584,
  MassStatusReqType: 585,
  NoPositions: 702,
  LongQty: 704,
  ShortQty: 705,
  PosReqID: 710,
  PosMaintRptID: 721,
  TotalNumPosReports: 727,
  PosReqResult: 728,
  SettlPrice: 730,
  TotNumReports: 911,
  AbsoluteTP: 1000,
  RelativeTP: 1001,
  AbsoluteSL: 1002,
  RelativeSL: 1003,
  TrailingSL: 1004,
  TriggerMethodSL: 1005,
  GuaranteedSL: 1006,
  SymbolName: 1007,
  SymbolDigits: 1008,
} as const;

/** MsgType (35) values of the cTrader FIX dialect. */
export const MsgType = {
  Heartbeat: '0',
  TestRequest: '1',
  ResendRequest: '2',
  Reject: '3',
  SequenceReset: '4',
  Logout: '5',
  ExecutionReport: '8',
  OrderCancelReject: '9',
  Logon: 'A',
  NewOrderSingle: 'D',
  OrderCancelRequest: 'F',
  OrderCancelReplaceRequest: 'G',
  OrderStatusRequest: 'H',
  MarketDataRequest: 'V',
  MarketDataSnapshot: 'W',
  MarketDataIncrementalRefresh: 'X',
  MarketDataRequestReject: 'Y',
  BusinessMessageReject: 'j',
  SecurityListRequest: 'x',
  SecurityList: 'y',
  OrderMassStatusRequest: 'AF',
  RequestForPositions: 'AN',
  PositionReport: 'AP',
} as const;

/**
 * Length fields and the data field that follows each. The value of a data
 * field may contain the SOH byte, so its end is found by length, not by
 * delimiter. These are the pairs present in Spotware's published dictionary.
 */
export const DATA_FIELD_OF_LENGTH: ReadonlyMap<number, number> = new Map([
  [90, 91], // SecureDataLen -> SecureData
  [93, 89], // SignatureLength -> Signature
  [95, 96], // RawDataLength -> RawData
  [354, 355], // EncodedTextLen -> EncodedText
]);

/** Tags whose values are never shown in logs, dumps or errors. */
export const SENSITIVE_TAGS: ReadonlySet<number> = new Set([Tag.Password]);

/** The repeating groups of the dialect: count tag, first tag of an entry, other member tags. */
export interface GroupSpec {
  /** The NumInGroup tag that announces the number of entries. */
  readonly count: number;
  /** The tag every entry starts with. */
  readonly first: number;
  /** The other tags an entry may contain. */
  readonly members: readonly number[];
}

export const Groups = {
  /** MarketDataRequest (V): entry types wanted. */
  MDEntryTypes: { count: Tag.NoMDEntryTypes, first: Tag.MDEntryType, members: [] },
  /** MarketDataRequest (V): symbols. */
  RelatedSym: { count: Tag.NoRelatedSym, first: Tag.Symbol, members: [] },
  /** MarketDataSnapshot (W): entries start with MDEntryType. */
  SnapshotEntries: {
    count: Tag.NoMDEntries,
    first: Tag.MDEntryType,
    members: [Tag.QuoteEntryID, Tag.MDEntryPx, Tag.MDEntrySize, Tag.MDEntryID],
  },
  /** MarketDataIncrementalRefresh (X): entries start with MDUpdateAction. */
  IncrementalEntries: {
    count: Tag.NoMDEntries,
    first: Tag.MDUpdateAction,
    members: [Tag.MDEntryType, Tag.MDEntryID, Tag.Symbol, Tag.MDEntryPx, Tag.MDEntrySize],
  },
  /** SecurityList (y): one entry per symbol. */
  Securities: {
    count: Tag.NoRelatedSym,
    first: Tag.Symbol,
    members: [Tag.SymbolName, Tag.SymbolDigits],
  },
  /** PositionReport (AP): the position quantity group. */
  Positions: { count: Tag.NoPositions, first: Tag.LongQty, members: [Tag.ShortQty] },
} as const satisfies Record<string, GroupSpec>;
