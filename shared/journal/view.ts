/** What GET /api/journal returns. */
import type { OpenPosition } from './model';
import type { Summary } from './metrics';
import type { DayNote, EditLog, JournalSettings, JournalTradeV2, SetupDef } from './schema';

export interface JournalView {
  schemaVersion: number;
  trades: JournalTradeV2[];
  open: OpenPosition[];
  summary: Summary;
  settings: JournalSettings;
  edits: EditLog[];
  days: Record<string, DayNote>;
  setups: Record<string, SetupDef>;
  /** CSV imports (newest last), with fill counts. */
  imports?: { id: string; at: number; file: string; preset: string; fills: number; trades: number }[];
}
