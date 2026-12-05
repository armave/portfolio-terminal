import { describe, expect, it } from 'vitest';
import { normalizePortfolioBackup } from '../domain/portfolio';
import {
  buildPortfolioBackupFilename,
  createPortfolioBackupBlob,
  createPortfolioBackupEnvelope,
  MAX_PORTFOLIO_BACKUP_FILE_BYTES,
  PORTFOLIO_BACKUP_FILE_EXTENSION,
  PORTFOLIO_BACKUP_MIME_TYPE,
  validatePortfolioBackupFileSize,
  createPortfolioBackupEnvelope
} from './portfolioBackupFile';

describe('portfolio backup file contract', () => {
  it('uses the same JSON extension for exported files and the import picker', () => {
    const filename = buildPortfolioBackupFilename(new Date('2026-11-02T12:00:00.000Z'));

    expect(PORTFOLIO_BACKUP_FILE_EXTENSION).toBe('.json');
    expect(filename).toBe('margin_portfolio_backup_2026-11-02.json');
    expect(filename.endsWith(PORTFOLIO_BACKUP_FILE_EXTENSION)).toBe(true);
  });

  it('serializes the versioned envelope used by export and accepted by import', async () => {
    const snapshot = { balance: 100, positions: {} };
    const envelope = createPortfolioBackupEnvelope(
      snapshot,
      new Date('2026-12-05T12:00:00.000Z')
    );
    const blob = createPortfolioBackupBlob(envelope);

    expect(blob.type).toBe(PORTFOLIO_BACKUP_MIME_TYPE);
    expect(blob.type).toBe('application/json');
    const serialized = JSON.parse(await blob.text());
    expect(serialized).toEqual(envelope);
    expect(normalizePortfolioBackup(serialized, Date.parse('2026-12-05T12:00:00.001Z')))
      .toMatchObject(snapshot);
  });

  it('creates a versioned backup envelope and rejects invalid snapshots', () => {
    const envelope = createPortfolioBackupEnvelope(
      { balance: 100, positions: {} },
      new Date('2026-12-04T12:00:00.000Z')
    );
    expect(envelope).toEqual({
      format: 'portfolio-terminal-backup',
      schemaVersion: 1,
      exportedAt: '2026-12-04T12:00:00.000Z',
      snapshot: { balance: 100, positions: {} }
    });
    expect(() => createPortfolioBackupEnvelope(null)).toThrow('snapshot must be an object');
  });

  it('creates a versioned backup envelope and rejects invalid snapshots', () => {
    const envelope = createPortfolioBackupEnvelope(
      { balance: 100, positions: {} },
      new Date('2026-12-04T12:00:00.000Z')
    );
    expect(envelope).toEqual({
      format: 'portfolio-terminal-backup',
      schemaVersion: 1,
      exportedAt: '2026-12-04T12:00:00.000Z',
      snapshot: { balance: 100, positions: {} }
    });
    expect(() => createPortfolioBackupEnvelope(null)).toThrow('snapshot must be an object');
  });

  it('accepts backups up to the import limit and rejects invalid or oversized files before parsing', () => {
    expect(MAX_PORTFOLIO_BACKUP_FILE_BYTES).toBe(20 * 1024 * 1024);
    expect(() => validatePortfolioBackupFileSize(MAX_PORTFOLIO_BACKUP_FILE_BYTES)).not.toThrow();
    expect(() => validatePortfolioBackupFileSize(MAX_PORTFOLIO_BACKUP_FILE_BYTES + 1))
      .toThrow('Portfolio backup exceeds the 20 MB import limit.');
    expect(() => validatePortfolioBackupFileSize(Number.NaN))
      .toThrow('Portfolio backup file has an invalid size.');
    expect(() => validatePortfolioBackupFileSize(-1))
      .toThrow('Portfolio backup file has an invalid size.');
  });

  it('serializes a versioned backup envelope accepted by the existing importer', async () => {
    const snapshot = { balance: 100, positions: {} };
    const envelope = createPortfolioBackupEnvelope(
      snapshot,
      new Date('2026-12-05T12:00:00.000Z')
    );
    const blob = createPortfolioBackupBlob(envelope);

    expect(blob.type).toBe(PORTFOLIO_BACKUP_MIME_TYPE);
    const serialized = JSON.parse(await blob.text());
    expect(serialized).toEqual(envelope);
    expect(normalizePortfolioBackup(serialized, Date.parse('2026-12-05T12:00:00.001Z')))
      .toMatchObject(snapshot);
  });

});
