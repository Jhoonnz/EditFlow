import { describe, expect, it } from 'vitest';
import { isProductionReport, productionReportHtml } from './productionReportPdf';

const report: EditFlowProductionReport = {
  workspaceName: 'Equipe',
  periodKey: '2026-09',
  periodLabel: 'setembro de 2026',
  periodKind: 'month',
  generatedAt: '28/09/2026',
  clientFilter: 'Todos os clientes',
  editorFilter: 'Todos os responsáveis',
  searchFilter: '',
  total: 1,
  shortCount: 0,
  clientCount: 1,
  editorCount: 1,
  byClient: [{ name: 'Canal A', count: 1, shortCount: 0 }],
  rows: [{ title: 'Vídeo A', client: 'Canal A', editor: 'Ana', completedAt: '28/09/2026', archived: false, short: false }],
};

describe('production report PDF', () => {
  it('validates matching summary and detail totals', () => {
    expect(isProductionReport(report)).toBe(true);
    expect(isProductionReport({ ...report, periodKind: 'week', periodKey: '2026-09-14' })).toBe(true);
    expect(isProductionReport({ ...report, periodKind: 'custom', periodKey: '2026-08-13_2026-08-28' })).toBe(true);
    expect(isProductionReport({ ...report, periodKind: 'custom', periodKey: '2026-08-28_2026-08-13' })).toBe(false);
    expect(isProductionReport({ ...report, periodKind: 'custom', periodKey: '2026-02-30_2026-03-01' })).toBe(false);
    expect(isProductionReport({ ...report, periodKind: 'week', periodKey: '2026-09' })).toBe(false);
    expect(isProductionReport({ ...report, total: 2 })).toBe(false);
    expect(isProductionReport({ ...report, periodKey: '../other' })).toBe(false);
    expect(isProductionReport({ ...report, shortCount: 1 })).toBe(false);
  });

  it('separates videos and shorts in the printable report', () => {
    const withShort: EditFlowProductionReport = {
      ...report,
      total: 2,
      shortCount: 1,
      byClient: [{ name: 'Canal A', count: 2, shortCount: 1 }],
      rows: [...report.rows, { title: 'Short A', client: 'Canal A', editor: 'Ana', completedAt: '28/09/2026', archived: false, short: true }],
    };
    expect(isProductionReport(withShort)).toBe(true);
    expect(isProductionReport({ ...withShort, byClient: [{ name: 'Canal A', count: 2, shortCount: 0 }] })).toBe(false);
    const html = productionReportHtml(withShort);
    expect(html).toContain('<span>Shorts concluídos</span><strong>1</strong>');
    expect(html).toContain('1 vídeo · 1 short');
  });

  it('escapes user-generated content in the printable document', () => {
    const html = productionReportHtml({ ...report, rows: [{ ...report.rows[0], title: '<img src=x onerror=alert(1)>' }] });
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('table-header-group');
  });

  it('labels selected periods in the printable report', () => {
    expect(productionReportHtml({ ...report, periodKind: 'week', periodKey: '2026-09-14' })).toContain('<p>Semana</p>');
    expect(productionReportHtml({ ...report, periodKind: 'custom', periodKey: '2026-08-13_2026-08-28', periodLabel: '13 de ago. de 2026 – 28 de ago. de 2026' })).toContain('<p>Intervalo personalizado</p>');
  });
});
