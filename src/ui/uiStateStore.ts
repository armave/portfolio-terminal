import { useEffect, useState } from 'preact/hooks';

let breakevenText = 'Post-sale floor: —';
const breakevenTextListeners = new Set<(text: string) => void>();

/** Publish the current combined-portfolio breakeven label. */
export function setBreakevenText(text: string): void {
  if (text === breakevenText) return;
  breakevenText = text;
  breakevenTextListeners.forEach((listener) => listener(breakevenText));
}

/** Subscribe to breakeven text and immediately deliver its current snapshot. */
export function subscribeBreakevenText(listener: (text: string) => void): () => void {
  breakevenTextListeners.add(listener);
  listener(breakevenText);
  return () => breakevenTextListeners.delete(listener);
}

export function useBreakevenText(): string {
  const [text, setText] = useState(breakevenText);
  useEffect(() => subscribeBreakevenText(setText), []);
  return text;
}

export interface CloudStatus {
  status: string;
  text: string;
  /** Timestamp of the most recent confirmed cloud sync, retained across later failures. */
  lastSyncedAt?: number | null;
}

let cloudStatus: CloudStatus = { status: 'idle', text: 'OFFLINE' };
const cloudStatusListeners = new Set<(status: CloudStatus) => void>();

export function setCloudStatusState(status: CloudStatus): void {
  if (status.status === cloudStatus.status && status.text === cloudStatus.text) return;
  cloudStatus = status;
  cloudStatusListeners.forEach((listener) => listener(cloudStatus));
}

/** Subscribe to cloud status and immediately deliver its current snapshot. */
export function subscribeCloudStatus(listener: (status: CloudStatus) => void): () => void {
  cloudStatusListeners.add(listener);
  listener(cloudStatus);
  return () => cloudStatusListeners.delete(listener);
}

export function useCloudStatus(): CloudStatus {
  const [status, setStatus] = useState(cloudStatus);
  useEffect(() => subscribeCloudStatus(setStatus), []);
  return status;
}

let cloudSyncStatus: CloudStatus = { status: 'idle', text: '' };
const cloudSyncStatusListeners = new Set<(status: CloudStatus) => void>();

/** Read the latest cloud-sync state for orchestration that must preserve a conflict. */
export function getCloudSyncStatus(): CloudStatus {
  return cloudSyncStatus;
}

export function setCloudSyncStatus(status: CloudStatus): void {
  const nextStatus: CloudStatus = status.status === 'synced'
    ? { ...status, lastSyncedAt: status.lastSyncedAt ?? Date.now() }
    : status.lastSyncedAt === undefined && cloudSyncStatus.lastSyncedAt
      ? { ...status, lastSyncedAt: cloudSyncStatus.lastSyncedAt }
      : status;
  if (
    nextStatus.status === cloudSyncStatus.status &&
    nextStatus.text === cloudSyncStatus.text &&
    nextStatus.lastSyncedAt === cloudSyncStatus.lastSyncedAt
  ) return;
  cloudSyncStatus = nextStatus;
  cloudSyncStatusListeners.forEach((listener) => listener(cloudSyncStatus));
}

/** Subscribe to cloud-sync status and immediately deliver its current snapshot. */
export function subscribeCloudSyncStatus(listener: (status: CloudStatus) => void): () => void {
  cloudSyncStatusListeners.add(listener);
  listener(cloudSyncStatus);
  return () => cloudSyncStatusListeners.delete(listener);
}

export function useCloudSyncStatus(): CloudStatus {
  const [status, setStatus] = useState(cloudSyncStatus);
  useEffect(() => subscribeCloudSyncStatus(setStatus), []);
  return status;
}

export interface AnalystConsensusState {
  text: string;
  title: string;
  className: string;
  /** Structured target fields are used when a provider returns a numeric consensus. */
  label?: string;
  value?: string;
  upsideText?: string;
  /** Signed percentage retained for compact, numeric-only admin presentation. */
  upsidePercent?: number;
  upsideTone?: 'positive' | 'negative' | 'neutral';
  analystCount?: number;
}

let analystConsensus: AnalystConsensusState = { text: '', title: '', className: 'hidden' };
const analystConsensusListeners = new Set<(state: AnalystConsensusState) => void>();

export function setAnalystConsensus(state: AnalystConsensusState): void {
  if (
    state.text === analystConsensus.text &&
    state.title === analystConsensus.title &&
    state.className === analystConsensus.className &&
    state.label === analystConsensus.label &&
    state.value === analystConsensus.value &&
    state.upsideText === analystConsensus.upsideText &&
    state.upsidePercent === analystConsensus.upsidePercent &&
    state.upsideTone === analystConsensus.upsideTone &&
    state.analystCount === analystConsensus.analystCount
  ) return;
  analystConsensus = state;
  analystConsensusListeners.forEach((listener) => listener(analystConsensus));
}

/**
 * Subscribe to analyst-consensus changes and immediately deliver the current
 * snapshot. The synchronous delivery closes the render-to-effect race where
 * startup can publish a target before the Preact hook installs its listener.
 */
export function subscribeAnalystConsensus(listener: (state: AnalystConsensusState) => void): () => void {
  analystConsensusListeners.add(listener);
  listener(analystConsensus);
  return () => analystConsensusListeners.delete(listener);
}

export function useAnalystConsensus(): AnalystConsensusState {
  const [state, setState] = useState(analystConsensus);
  useEffect(() => subscribeAnalystConsensus(setState), []);
  return state;
}

export interface BoardTitleState {
  title: string;
  showDailyMove: boolean;
  /** Position identity metadata, kept separate from target presentation. */
  shareCount?: number;
  dailyMovePercent?: number;
  /** Provider-reported absolute daily move, formatted only when its quote currency is USD. */
  dailyMoveUsdText?: string;
  /** Margin-only user target; never populate this for a guest Stocks desk. */
  marginPtValue?: string;
  marginPtReturnText?: string;
  marginPtTitle?: string;
}

let boardTitle: BoardTitleState = { title: 'COMBINED PORTFOLIO', showDailyMove: false };
const boardTitleListeners = new Set<(state: BoardTitleState) => void>();

export function setBoardTitle(state: BoardTitleState): void {
  if (
    state.title === boardTitle.title &&
    state.showDailyMove === boardTitle.showDailyMove &&
    state.shareCount === boardTitle.shareCount &&
    state.dailyMovePercent === boardTitle.dailyMovePercent &&
    state.dailyMoveUsdText === boardTitle.dailyMoveUsdText &&
    state.marginPtValue === boardTitle.marginPtValue &&
    state.marginPtReturnText === boardTitle.marginPtReturnText &&
    state.marginPtTitle === boardTitle.marginPtTitle
  ) return;
  boardTitle = state;
  boardTitleListeners.forEach((listener) => listener(boardTitle));
}

/** Subscribe to the board title and immediately deliver its current snapshot. */
export function subscribeBoardTitle(listener: (state: BoardTitleState) => void): () => void {
  boardTitleListeners.add(listener);
  listener(boardTitle);
  return () => boardTitleListeners.delete(listener);
}

export function useBoardTitle(): BoardTitleState {
  const [state, setState] = useState(boardTitle);
  useEffect(() => subscribeBoardTitle(setState), []);
  return state;
}
