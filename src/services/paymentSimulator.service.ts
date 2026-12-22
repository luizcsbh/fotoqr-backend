import { randomUUID } from 'crypto';

/**
 * Simulated payment gateway: decides the outcome of a charge without contacting anyone. It never
 * receives card data: the browser recognizes the fictitious numbers below and sends only the token. The
 * Pix and boleto codes it returns are not payable.
 */

export type PaymentMethod = 'pix' | 'card' | 'boleto';
export const PAYMENT_METHODS: PaymentMethod[] = ['pix', 'card', 'boleto'];

interface SimulatedCard {
  token: string;
  label: string;
  /** Widely published test number, not a real account. */
  number: string;
  declineReason: string | null;
}

export const SIMULATED_CARDS: SimulatedCard[] = [
  { token: 'sim_card_approved', label: 'Pagamento aprovado', number: '4111111111111111', declineReason: null },
  { token: 'sim_card_declined', label: 'Recusado pelo banco', number: '4000000000000002', declineReason: 'Cartão recusado pelo banco emissor.' },
  { token: 'sim_card_no_funds', label: 'Saldo insuficiente', number: '4000000000009995', declineReason: 'Saldo ou limite insuficiente.' },
  { token: 'sim_card_expired', label: 'Cartão vencido', number: '4000000000000069', declineReason: 'Cartão vencido.' },
];

export interface GatewayCharge {
  gatewayId: string;
  status: 'pending' | 'approved' | 'declined';
  failureReason: string | null;
  paymentCode: string | null;
  cardLast4: string | null;
  expiresAt: Date | null;
}

const PIX_TTL_MS = 30 * 60 * 1000;
const BOLETO_TTL_MS = 3 * 24 * 60 * 60 * 1000;

export const paymentSimulator = {
  findCard(token: unknown): SimulatedCard | undefined {
    return SIMULATED_CARDS.find((card) => card.token === token);
  },

  createCharge(method: PaymentMethod, card?: SimulatedCard): GatewayCharge {
    const gatewayId = `sim_${randomUUID()}`;
    if (method === 'card') {
      if (!card) throw new Error('Cartão de teste obrigatório.');
      return {
        gatewayId,
        status: card.declineReason ? 'declined' : 'approved',
        failureReason: card.declineReason,
        paymentCode: null,
        cardLast4: card.number.slice(-4),
        expiresAt: null,
      };
    }
    return {
      gatewayId,
      status: 'pending',
      failureReason: null,
      paymentCode:
        method === 'pix'
          ? `PIX-SIMULADO-NAO-PAGAR-${gatewayId}`
          : 'BOLETO SIMULADO 00000.00000 00000.000000 00000.000000 0 00000000000000',
      cardLast4: null,
      expiresAt: new Date(Date.now() + (method === 'pix' ? PIX_TTL_MS : BOLETO_TTL_MS)),
    };
  },
};
