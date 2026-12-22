// The only tokens DeepCode will sign a payment for.
//
// A quote names its own token address, EIP-712 domain and sometimes decimals.
// None of that is trusted: a server could name a worthless contract, or claim 18
// decimals so that "0.01" on screen is a fortune on chain. The quote has to match
// a row here, and what gets signed is built from the row.
//
// Sources, checked 2026-12-22. A row needs both to agree before it is added:
//   addresses       https://developers.circle.com/stablecoins/usdc-contract-addresses
//   name / version  https://github.com/x402-foundation/x402/blob/main/typescript/packages/mechanisms/evm/src/defaultAssets.ts
//   / decimals      (the domain name really does differ: "USD Coin" on Base, "USDC" on Base Sepolia)

export interface PaymentAsset {
  /** CAIP-2 network id. */
  readonly network: string;
  readonly networkName: string;
  readonly testnet: boolean;
  readonly chainId: number;
  readonly symbol: 'USDC';
  readonly address: string;
  /** EIP-712 domain of the token contract. */
  readonly domainName: string;
  readonly domainVersion: string;
}

// `@__PURE__` lets a bundle that never pays leave these tables out.

/** One value for every row, so amounts on different networks can be added up. */
export const USDC_DECIMALS = 6;

export const DEFAULT_PAYMENT_NETWORKS: readonly string[] = /* @__PURE__ */ Object.freeze([
  'eip155:84532',
]);

export const PAYMENT_ASSETS: readonly PaymentAsset[] = /* @__PURE__ */ Object.freeze([
  /* @__PURE__ */ Object.freeze({
    network: 'eip155:84532',
    networkName: 'Base Sepolia',
    testnet: true,
    chainId: 84532,
    symbol: 'USDC',
    address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    domainName: 'USDC',
    domainVersion: '2',
  } as const),
  /* @__PURE__ */ Object.freeze({
    network: 'eip155:8453',
    networkName: 'Base',
    testnet: false,
    chainId: 8453,
    symbol: 'USDC',
    address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    domainName: 'USD Coin',
    domainVersion: '2',
  } as const),
]);

export function paymentAsset(network: string): PaymentAsset | undefined {
  return PAYMENT_ASSETS.find((asset) => asset.network === network);
}
