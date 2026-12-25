// The only tokens DeepCode will sign a payment for.
//
// A quote names its own token address, EIP-712 domain and sometimes decimals.
// None of that is trusted: a server could name a worthless contract, or claim 18
// decimals so that "0.01" on screen is a fortune on chain. The quote has to match
// a row here, and what gets signed is built from the row.
//
// Before a row is added, its address and its domain each need an official source:
//   USDC addresses   https://developers.circle.com/stablecoins/usdc-contract-addresses
//   USDC domains     https://github.com/x402-foundation/x402/blob/main/typescript/packages/mechanisms/evm/src/defaultAssets.ts
//                    (the name really does differ: "USD Coin" on Base, "USDC" elsewhere)
//   USDT0 on X Layer https://web3.okx.com/onchainos/dev-docs/payments/api-http-onetime
//                    and the table in OKX's @okxweb3/x402-evm 0.2.1
// Base checked 2026-12-22. X Layer checked 2026-12-23, also against the contracts:
// `DOMAIN_SEPARATOR()` equals the hash of name, version, chain id and address here.
//
// Not to be confused on X Layer: 0x74b7…6d22 is an older, bridged USDC that calls
// itself "USD Coin" and is not issued by Circle.

/** Every one is a dollar with 6 decimals, so amounts can be added up. */
export type PaymentToken = 'USDC' | 'USDT0';

export interface PaymentAsset {
  /** CAIP-2 network id. */
  readonly network: string;
  readonly networkName: string;
  readonly testnet: boolean;
  readonly chainId: number;
  readonly symbol: PaymentToken;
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
export const DEFAULT_PAYMENT_TOKENS: readonly string[] = /* @__PURE__ */ Object.freeze(['USDC']);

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
  /* @__PURE__ */ Object.freeze({
    network: 'eip155:1952',
    networkName: 'X Layer testnet',
    testnet: true,
    chainId: 1952,
    symbol: 'USDC',
    address: '0xDec90b78111Ba2fc6FC6d84d8B9ec159A2d4b9B3',
    domainName: 'USDC',
    domainVersion: '2',
  } as const),
  /* @__PURE__ */ Object.freeze({
    network: 'eip155:1952',
    networkName: 'X Layer testnet',
    testnet: true,
    chainId: 1952,
    symbol: 'USDT0',
    address: '0x9e29b3AaDa05Bf2D2c827Af80Bd28Dc0b9b4FB0c',
    domainName: 'USD₮0',
    domainVersion: '1',
  } as const),
  /* @__PURE__ */ Object.freeze({
    network: 'eip155:196',
    networkName: 'X Layer',
    testnet: false,
    chainId: 196,
    symbol: 'USDC',
    address: '0xB6CEceAB302E2E4948951eE7843FC24E92933061',
    domainName: 'USDC',
    domainVersion: '2',
  } as const),
  /* @__PURE__ */ Object.freeze({
    network: 'eip155:196',
    networkName: 'X Layer',
    testnet: false,
    chainId: 196,
    symbol: 'USDT0',
    address: '0x779Ded0c9e1022225f8E0630b35a9b54bE713736',
    domainName: 'USD₮0',
    domainVersion: '1',
  } as const),
]);

/** Every token of a network. */
export function paymentAssets(network: string): PaymentAsset[] {
  return PAYMENT_ASSETS.filter((asset) => asset.network === network);
}

/** The token at an address, as a ledger entry names it. */
export function paymentAsset(network: string, address: string): PaymentAsset | undefined {
  return paymentAssets(network).find((asset) => sameAddress(asset.address, address));
}

export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
