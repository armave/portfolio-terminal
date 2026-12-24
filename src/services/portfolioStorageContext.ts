import { logSafeDiagnostic } from './safeDiagnostics';
import { STORAGE_KEY_STATE,STORAGE_KEY_STATE_RECOVERY,STORAGE_KEY_DERIVED_CACHE,STORAGE_KEY_LEGACY_STATE,HISTORY_DATABASE_VERSION,HISTORY_OBJECT_STORE,PORTFOLIO_STATE_RECORD_KEY,PORTFOLIO_STATE_RECOVERY_RECORD_KEY,LEGACY_PORTFOLIO_STORAGE_SCOPE,buildScopedStorageKey,buildScopedHistoryDatabaseName } from './portfolioStorageNamespace';
import { decodePortfolioStateSnapshotJson } from './portfolioStateStorageCodec.ts';
export { STORAGE_KEY_STATE,STORAGE_KEY_STATE_RECOVERY,STORAGE_KEY_DERIVED_CACHE,STORAGE_KEY_LEGACY_STATE,HISTORY_OBJECT_STORE,PORTFOLIO_STATE_RECORD_KEY,PORTFOLIO_STATE_RECOVERY_RECORD_KEY,LEGACY_PORTFOLIO_STORAGE_SCOPE };
export const STORAGE_KEY_RULES='tradernet_rules_v1',STORAGE_KEY_RULES_RECOVERY='tradernet_rules_v1_recovery_v1';
export const STORAGE_KEY_REFRESH_INTERVAL='quote_refresh_interval',STORAGE_KEY_GUEST_REFRESH_INTERVAL='quote_refresh_interval_guest_v1',STORAGE_KEY_WORKSPACE_DISCLOSURES='portfolio_workspace_disclosures_v1',STORAGE_KEY_PORTFOLIO_PERFORMANCE_PERIOD='portfolio_performance_period_v1';
export const PORTFOLIO_STORAGE_SCOPE_MARKER='portfolio_session_storage_v1',INDEXED_DB_OPERATION_TIMEOUT_MS=2_000;
export interface ClosedHistorySnapshot { brokerExecutedTrades:unknown[]; cashflows:unknown[]; }
export interface PortfolioStateComparableCacheEntry { encodedValue:string; comparable:string; snapshot:Record<string,unknown>; }
export function getBrowserStorage():Storage|null { return typeof localStorage!=='undefined'&&localStorage?localStorage:null; }
function initialPortfolioStorageScope():string {
 let storage:Storage|null;
 try { storage=getBrowserStorage();if(!storage)return typeof window==='undefined'?LEGACY_PORTFOLIO_STORAGE_SCOPE:'offline';if(storage.getItem(PORTFOLIO_STORAGE_SCOPE_MARKER)==='1')return'offline'; }
 catch { return typeof window==='undefined'?LEGACY_PORTFOLIO_STORAGE_SCOPE:'offline'; }
 try { if(typeof sessionStorage!=='undefined'&&sessionStorage.getItem(PORTFOLIO_STORAGE_SCOPE_MARKER)==='1')return'offline'; } catch { /* sessionStorage may be disabled while localStorage remains available. */ }
 return LEGACY_PORTFOLIO_STORAGE_SCOPE;
}
export let activePortfolioStorageScope=initialPortfolioStorageScope();
export function setActivePortfolioStorageScope(scope:string):void { activePortfolioStorageScope=scope; }
export function getActivePortfolioStorageScope():string { return activePortfolioStorageScope; }
export function scopedStorageKey(key:string,scope=activePortfolioStorageScope):string { return buildScopedStorageKey(key,scope); }
function scopedHistoryDatabaseName(scope=activePortfolioStorageScope):string { return buildScopedHistoryDatabaseName(scope); }
export function historyStorageTimeout(message:string):Error { const e=new Error(message);e.name='TimeoutError';return e; }
export function isExplicitPortfolioReset(state:Record<string,unknown>):boolean {
 const events=state.transactionEvents;if(!Array.isArray(events)||events.length===0)return false;const last=events[events.length-1];
 return Boolean(last&&typeof last==='object'&&(last as Record<string,unknown>).type==='portfolio.reset');
}
export function parseJsonRecord(raw:string|null):Record<string,unknown>|null {
 if(!raw)return null;try{const value:unknown=JSON.parse(raw);return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;}catch{return null;}
}
export function parsePortfolioStateSnapshot(raw:string|null):Record<string,unknown>|null {
 if(!raw)return null;try{return parseJsonRecord(decodePortfolioStateSnapshotJson(raw));}catch(error){logSafeDiagnostic('warn','browser-storage',error);return null;}
}
export function selectNewestPortfolioStateSnapshots(candidates:Array<Record<string,unknown>|null>):{current:Record<string,unknown>|null;recovery:Record<string,unknown>|null} {
 const unique:Array<{snapshot:Record<string,unknown>;updatedAt:number;order:number}>=[],fingerprints=new Set<string>();
 candidates.forEach((snapshot,order)=>{if(!snapshot)return;let fingerprint:string;try{fingerprint=JSON.stringify(snapshot);}catch{return;}if(fingerprints.has(fingerprint))return;fingerprints.add(fingerprint);const n=Number(snapshot.lastUpdated);unique.push({snapshot,updatedAt:Number.isFinite(n)&&n>0?n:0,order});});
 unique.sort((a,b)=>b.updatedAt-a.updatedAt||a.order-b.order);
 return {current:unique[0]?.snapshot??null,recovery:unique[1]?.snapshot??unique[0]?.snapshot??null};
}
export function normalizeHistorySnapshot(value:unknown):ClosedHistorySnapshot|null {
 if(!value||typeof value!=='object'||Array.isArray(value))return null;const c=value as Record<string,unknown>;
 if(!Array.isArray(c.brokerExecutedTrades)&&!Array.isArray(c.cashflows))return null;
 return {brokerExecutedTrades:Array.isArray(c.brokerExecutedTrades)?c.brokerExecutedTrades:[],cashflows:Array.isArray(c.cashflows)?c.cashflows:[]};
}
export const portfolioStateSnapshotCacheByScope=new Map<string,Record<string,unknown>>();
export const portfolioStateComparableCacheByScope=new Map<string,PortfolioStateComparableCacheEntry>();
export function openPortfolioStorageDatabase(
  scope = activePortfolioStorageScope,
  timeoutMs = INDEXED_DB_OPERATION_TIMEOUT_MS
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable'));
      return;
    }

    const request = indexedDB.open(scopedHistoryDatabaseName(scope), HISTORY_DATABASE_VERSION);
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(historyStorageTimeout('Opening closed-history storage timed out.'));
    }, timeoutMs);
    const rejectRequest = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    };

    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(HISTORY_OBJECT_STORE)) {
        request.result.createObjectStore(HISTORY_OBJECT_STORE);
      }
    };
    request.onsuccess = () => {
      if (settled) {
        // A request that completes after its deadline must not leak a connection.
        request.result.close();
        return;
      }
      settled = true;
      clearTimeout(timeout);
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => rejectRequest(request.error || new Error('Could not open closed-history storage'));
    request.onblocked = () => rejectRequest(new Error('Closed-history storage upgrade is blocked by another tab'));
  });
}
