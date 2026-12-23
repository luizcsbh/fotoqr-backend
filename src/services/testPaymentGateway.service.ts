import { randomUUID } from 'crypto';
import type { ChargeRequest, ChargeResult, GatewayCharge, PaymentGateway } from './paymentGateway.service.js';

/**
 * Test payment gateway: decides the outcome of a charge without contacting anyone. The Pix and boleto
 * codes it returns are not payable, and those charges are confirmed by themselves after a few seconds.
 */

/** Widely published test numbers, not real accounts. */
const TEST_CARDS = [
  { token: 'test_card_approved', label: 'aprovado', number: '4111111111111111', declineReason: null },
  { token: 'test_card_declined', label: 'recusado', number: '4000000000000002', declineReason: 'Cartão recusado pelo banco emissor.' },
  { token: 'test_card_no_funds', label: 'sem saldo', number: '4000000000009995', declineReason: 'Saldo ou limite insuficiente.' },
];

const CONFIRMATION_DELAY_MS = 10_000;
const PIX_TTL_MS = 30 * 60 * 1000;
const BOLETO_TTL_MS = 3 * 24 * 60 * 60 * 1000;

export const testPaymentGateway: PaymentGateway = {
  methods: ['card', 'pix', 'boleto'],
  testCards: TEST_CARDS.map(({ token, label, number }) => ({ token, label, number })),

  async createCharge({ method, amountCents, cardToken }: ChargeRequest): Promise<GatewayCharge> {
    // The creation time and the amount go in the id, so that getCharge needs no storage
    const gatewayId = `test_${Date.now()}_${amountCents}_${randomUUID()}`;
    if (method === 'card') {
      const card = TEST_CARDS.find((item) => item.token === cardToken);
      if (!card) return { gatewayId, status: 'failed', failureReason: 'Use um dos cartões de teste.' };
      const cardLast4 = card.number.slice(-4);
      return card.declineReason
        ? { gatewayId, status: 'failed', failureReason: card.declineReason, cardLast4 }
        : { gatewayId, status: 'paid', paidAmountCents: amountCents, cardLast4 };
    }
    return {
      gatewayId,
      status: 'pending',
      paymentCode:
        method === 'pix'
          ? `PIX-DE-TESTE-NAO-PAGAR-${gatewayId}`
          : 'BOLETO DE TESTE 00000.00000 00000.000000 00000.000000 0 00000000000000',
      expiresAt: new Date(Date.now() + (method === 'pix' ? PIX_TTL_MS : BOLETO_TTL_MS)),
    };
  },

  async getCharge(gatewayId: string): Promise<ChargeResult> {
    const [, createdAt, amountCents] = gatewayId.split('_');
    if (Date.now() - Number(createdAt) < CONFIRMATION_DELAY_MS) return { status: 'pending' };
    return { status: 'paid', paidAmountCents: Number(amountCents) };
  },
};
