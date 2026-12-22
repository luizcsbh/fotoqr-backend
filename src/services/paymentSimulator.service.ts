import { randomUUID } from 'crypto';

/**
 * Simulated payment gateway: decides the outcome of a charge without contacting anyone. It never
 * receives card numbers, only the token of one of the fictitious cards below, and the Pix and boleto
 * codes it returns are not payable.
 */

export type PaymentMethod = 'pix' | 'card' | 'boleto';
export const PAYMENT_METHODS: PaymentMethod[] = ['pix', 'card', 'boleto'];

interface SimulatedCard {
  token: string;
  label: string;
  last4: string;
  declineReason: string | null;
}

export const SIMULATED_CARDS: SimulatedCard[] = [
  { token: 'sim_card_approved', label: 'Pagamento aprovado', last4: '1111', declineReason: null },
  { token: 'sim_card_declined', label: 'Recusado pelo banco', last4: '0002', declineReason: 'Cartão recusado pelo banco emissor.' },
  { token: 'sim_card_no_funds', label: 'Saldo insuficiente', last4: '9995', declineReason: 'Saldo ou limite insuficiente.' },
  { token: 'sim_card_expired', label: 'Cartão vencido', last4: '0069', declineReason: 'Cartão vencido.' },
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
        cardLast4: card.last4,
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
