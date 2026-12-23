import { env } from '../config/env.js';
import { testPaymentGateway } from './testPaymentGateway.service.js';

/** Contract between the plan checkout and whoever charges the customer. */

export type PaymentMethod = 'pix' | 'card' | 'boleto';
export type ChargeStatus = 'pending' | 'paid' | 'failed' | 'expired';

export interface ChargeRequest {
  method: PaymentMethod;
  amountCents: number;
  /** Created in the browser: card data never reaches this server. */
  cardToken?: string;
}

/** What was really received, as told by the gateway: the plan is only activated if it matches the charge. */
export type ChargeResult =
  | { status: 'paid'; paidAmountCents: number }
  | { status: Exclude<ChargeStatus, 'paid'>; paidAmountCents?: undefined };

export type GatewayCharge = ChargeResult & {
  gatewayId: string;
  /** Shown to the customer when the charge fails. */
  failureReason?: string;
  /** Pix "copia e cola" or boleto line. */
  paymentCode?: string;
  cardLast4?: string;
  expiresAt?: Date;
};

export interface PaymentGateway {
  methods: PaymentMethod[];
  /** Fictitious cards the payment page accepts. */
  testCards: Array<{ token: string; label: string; number: string }>;
  createCharge(request: ChargeRequest): Promise<GatewayCharge>;
  getCharge(gatewayId: string): Promise<ChargeResult>;
}

export const paymentGateway = {
  /**
   * The test gateway takes no money, so it is never used in production, where anyone could get a paid
   * plan with a test card. With no gateway, paid plans are only granted by an administrator.
   */
  get(): PaymentGateway | null {
    return env.NODE_ENV === 'production' ? null : testPaymentGateway;
  },
};
