import PDFDocument from 'pdfkit';
import { PlanPayment } from '../models/schema.js';
import { formatTaxDocument } from '../utils/taxDocument.js';

/**
 * Test service invoice (NFS-e) of a paid plan. Nothing is sent to a city hall or to the national NFS-e
 * system, and every document says it has no fiscal value. The invoice number is the payment id.
 */

/** Illustrative rate: the real one depends on the city, the service code and the tax regime. */
const ISS_RATE_BPS = 500;

const NOTICE = 'NOTA DE TESTE - SEM VALOR FISCAL';

/** Company that issues the invoice. Fields left empty are not printed. */
const PROVIDER = {
  name: 'SALTO TECNOLOGIA LTDA',
  cnpj: '57.977.904/0001-99',
  municipalRegistration: '',
  address: 'Rua Iribá, 404, Santa Cruz, Belo Horizonte',
  email: 'contato@saltotecnologia.com.br',
};

const describe = (payment: PlanPayment) => `Assinatura mensal do plano ${payment.planName}`;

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

export const testInvoice = {
  calculateIss(amountCents: number): number {
    return Math.round((amountCents * ISS_RATE_BPS) / 10_000);
  },

  /** Own layout on purpose: it must not be mistaken for (or accepted as) an official NFS-e XML. */
  buildXml(payment: PlanPayment): string {
    const fields: Array<[string, string]> = [
      ['Aviso', NOTICE],
      ['Numero', String(payment.id)],
      ['EmitidaEm', payment.paidAt?.toISOString() ?? ''],
      ['PrestadorNome', PROVIDER.name],
      ['PrestadorDocumento', PROVIDER.cnpj],
      ['PrestadorInscricaoMunicipal', PROVIDER.municipalRegistration],
      ['PrestadorEndereco', PROVIDER.address],
      ['PrestadorEmail', PROVIDER.email],
      ['TomadorNome', payment.customerName],
      ['TomadorDocumento', payment.customerDocument],
      ['Descricao', describe(payment)],
      ['ValorServico', (payment.amountCents / 100).toFixed(2)],
      ['AliquotaIss', (ISS_RATE_BPS / 100).toFixed(2)],
      ['ValorIss', (this.calculateIss(payment.amountCents) / 100).toFixed(2)],
    ];
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<NotaFiscalDeTeste semValorFiscal="true">',
      ...fields.filter(([, value]) => value).map(([tag, value]) => `  <${tag}>${escapeXml(value)}</${tag}>`),
      '</NotaFiscalDeTeste>',
      '',
    ].join('\n');
  },

  buildPdf(payment: PlanPayment): Promise<Buffer> {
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

      doc.fillColor('#0F172A').fontSize(18).text('Nota de serviço de teste', left, 60, { width });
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
          if (!value) continue;
          const y = doc.y;
          doc.font('Helvetica').fontSize(10).fillColor('#64748B').text(label, left, y, { width: 140 });
          const labelBottom = doc.y;
          doc.fillColor('#0F172A').text(value, left + 150, y, { width: width - 150 });
          doc.y = Math.max(labelBottom, doc.y) + 4;
        }
      };

      section('Dados da nota', [
        ['Número', String(payment.id)],
        ['Emitida em', formatDateTime(payment.paidAt)],
      ]);
      section('Prestador', [
        ['Nome', PROVIDER.name],
        ['CNPJ', PROVIDER.cnpj],
        ['Inscrição municipal', PROVIDER.municipalRegistration],
        ['Endereço', PROVIDER.address],
        ['E-mail', PROVIDER.email],
      ]);
      section('Tomador', [
        ['Nome', payment.customerName],
        ['CPF/CNPJ', formatTaxDocument(payment.customerDocument)],
      ]);
      section('Serviço', [
        ['Descrição', describe(payment)],
        ['Valor do serviço', formatMoney(payment.amountCents)],
        [`ISS (${(ISS_RATE_BPS / 100).toLocaleString('pt-BR')}%, ilustrativo)`, formatMoney(this.calculateIss(payment.amountCents))],
      ]);

      doc.end();
    });
  },
};
