import { randomBytes } from 'crypto';
import PDFDocument from 'pdfkit';
import { SimulatedInvoice } from '../models/schema.js';
import { formatTaxDocument } from '../utils/taxDocument.js';

/**
 * Simulated service invoice (NFS-e) issuer. Nothing is sent to a city hall or to the national NFS-e
 * system, and every document it produces says it has no fiscal value.
 */

/** Illustrative rate: the real one depends on the city, the service code and the tax regime. */
export const SIMULATED_ISS_RATE_BPS = 500;

const NOTICE = 'SIMULAÇÃO - SEM VALOR FISCAL';
const PROVIDER_NAME = 'FotoQREventos (prestador fictício)';
const PROVIDER_DOCUMENT = '00.000.000/0000-00';

const STATUS_LABELS: Record<string, string> = {
  issued: 'Autorizada (simulação)',
  rejected: 'Rejeitada (simulação)',
  canceled: 'Cancelada (simulação)',
};

export interface IssueResult {
  status: 'issued' | 'rejected';
  verificationCode: string | null;
  rejectionReason: string | null;
  issuedAt: Date | null;
}

const formatMoney = (cents: number) =>
  (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const formatDateTime = (date: Date | null) =>
  date ? new Date(date).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '-';

const escapeXml = (value: string) =>
  value
    // Control characters are not allowed in XML 1.0, not even escaped
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export const invoiceSimulator = {
  calculateIss(amountCents: number): number {
    return Math.round((amountCents * SIMULATED_ISS_RATE_BPS) / 10_000);
  },

  issue(reject: boolean): IssueResult {
    if (reject) {
      return {
        status: 'rejected',
        verificationCode: null,
        rejectionReason: 'Rejeição simulada: o emissor não autorizou a nota.',
        issuedAt: null,
      };
    }
    return {
      status: 'issued',
      verificationCode: `SIM-${randomBytes(4).toString('hex').toUpperCase()}`,
      rejectionReason: null,
      issuedAt: new Date(),
    };
  },

  /** Own layout on purpose: it must not be mistaken for (or accepted as) an official NFS-e XML. */
  buildXml(invoice: SimulatedInvoice): string {
    const fields: Array<[string, string]> = [
      ['Aviso', NOTICE],
      ['Numero', String(invoice.id)],
      ['Situacao', invoice.status],
      ['CodigoVerificacao', invoice.verificationCode ?? ''],
      ['EmitidaEm', invoice.issuedAt?.toISOString() ?? ''],
      ['CanceladaEm', invoice.canceledAt?.toISOString() ?? ''],
      ['PrestadorNome', PROVIDER_NAME],
      ['PrestadorDocumento', PROVIDER_DOCUMENT],
      ['TomadorNome', invoice.customerName],
      ['TomadorDocumento', invoice.customerDocument],
      ['Descricao', invoice.description],
      ['ValorServico', (invoice.amountCents / 100).toFixed(2)],
      ['AliquotaIss', (invoice.issRateBps / 100).toFixed(2)],
      ['ValorIss', (invoice.issAmountCents / 100).toFixed(2)],
    ];
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<NotaFiscalSimulada semValorFiscal="true">',
      ...fields.map(([tag, value]) => `  <${tag}>${escapeXml(value)}</${tag}>`),
      '</NotaFiscalSimulada>',
      '',
    ].join('\n');
  },

  buildPdf(invoice: SimulatedInvoice): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const left = 50;
      const width = doc.page.width - left * 2;

      doc.save();
      doc.rotate(-45, { origin: [doc.page.width / 2, doc.page.height / 2] });
      doc
        .font('Helvetica-Bold')
        .fontSize(44)
        .fillColor('#DC2626', 0.12)
        .text('SEM VALOR FISCAL', 0, doc.page.height / 2 - 22, { width: doc.page.width, align: 'center' });
      doc.restore();

      doc.rect(0, 0, doc.page.width, 32).fill('#DC2626');
      doc.fillColor('#FFFFFF', 1).fontSize(12).text(NOTICE, left, 11, { width, align: 'center' });

      doc.fillColor('#0F172A').fontSize(18).text('Nota de serviço simulada', left, 60, { width });
      doc
        .font('Helvetica')
        .fontSize(10)
        .fillColor('#475569')
        .text('Documento de teste. Não foi enviado a nenhuma prefeitura nem à Receita Federal.', { width });

      const section = (title: string, rows: Array<[string, string]>) => {
        doc.moveDown(1.5);
        doc.font('Helvetica-Bold').fontSize(12).fillColor('#0F172A').text(title, left, doc.y, { width });
        doc.moveDown(0.4);
        for (const [label, value] of rows) {
          const y = doc.y;
          doc.font('Helvetica').fontSize(10).fillColor('#64748B').text(label, left, y, { width: 140 });
          const labelBottom = doc.y;
          doc.fillColor('#0F172A').text(value, left + 150, y, { width: width - 150 });
          doc.y = Math.max(labelBottom, doc.y) + 4;
        }
      };

      section('Dados da nota', [
        ['Número', String(invoice.id)],
        ['Situação', STATUS_LABELS[invoice.status] ?? invoice.status],
        ['Código de verificação', invoice.verificationCode ?? '-'],
        ['Emitida em', formatDateTime(invoice.issuedAt)],
        ...(invoice.canceledAt ? [['Cancelada em', formatDateTime(invoice.canceledAt)] as [string, string]] : []),
      ]);
      section('Prestador', [
        ['Nome', PROVIDER_NAME],
        ['CNPJ', PROVIDER_DOCUMENT],
      ]);
      section('Tomador', [
        ['Nome', invoice.customerName],
        ['CPF/CNPJ', formatTaxDocument(invoice.customerDocument)],
      ]);
      section('Serviço', [
        ['Descrição', invoice.description],
        ['Valor do serviço', formatMoney(invoice.amountCents)],
        [`ISS (${(invoice.issRateBps / 100).toLocaleString('pt-BR')}%, ilustrativo)`, formatMoney(invoice.issAmountCents)],
      ]);

      doc.end();
    });
  },
};
