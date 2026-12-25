// The page that `okx-wallet.ts` serves. It holds no text from a server: only our
// summary, the payer from the settings and a row of the asset table.

import type { PaymentAsset } from './assets.js';
import type { OkxSignOptions } from './okx-wallet.js';

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * For a wallet that does not have the network yet. The wallet uses these; nothing
 * in DeepCode connects to them. Sources, checked 2026-12-23:
 *   https://docs.base.org/base-chain/quickstart/connecting-to-base
 *   https://web3.okx.com/onchainos/dev-docs/xlayer/developer/build-on-xlayer/network-information
 */
const CHAINS: Record<string, [coin: string, rpc: string, explorer: string]> = {
  'eip155:84532': ['ETH', 'https://sepolia.base.org', 'https://sepolia.basescan.org'],
  'eip155:8453': ['ETH', 'https://mainnet.base.org', 'https://basescan.org'],
  'eip155:1952': [
    'OKB',
    'https://testrpc.xlayer.tech/terigon',
    'https://www.okx.com/web3/explorer/xlayer-test',
  ],
  'eip155:196': ['OKB', 'https://rpc.xlayer.tech', 'https://www.okx.com/web3/explorer/xlayer'],
};

/** The argument of `wallet_addEthereumChain`. */
function chainOf({ network, chainId, networkName }: PaymentAsset) {
  const [coin, rpc, explorer] = CHAINS[network]!;
  return {
    chainId: `0x${chainId.toString(16)}`,
    chainName: networkName,
    rpcUrls: [rpc],
    blockExplorerUrls: [explorer],
    nativeCurrency: { name: coin, symbol: coin, decimals: 18 },
  };
}

export function okxPage(
  { payer, asset, summary, units }: Pick<OkxSignOptions, 'payer' | 'asset' | 'summary' | 'units'>,
  nonce: string,
): string {
  const data = escape(JSON.stringify({ payer, chain: chainOf(asset) }));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DeepCode payment</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 34rem; margin: 12vh auto; padding: 0 1.25rem; }
  h1 { font-size: 1.25rem; }
  p { overflow-wrap: anywhere; }
  button { font: inherit; padding: 0.5rem 1rem; margin-right: 0.5rem; }
</style>
</head>
<body>
<main id="payment" data-payment="${data}">
  <h1>DeepCode asks you to sign a payment</h1>
  <p><strong>${escape(summary)}</strong></p>
  <p>Paid from ${escape(payer)}. It cannot be undone. OKX Wallet shows the amount and the recipient again; sign only if they are the same. It may write the amount in the token’s smallest unit, as ${escape(units)}.</p>
  <p><button id="sign">Sign with OKX Wallet</button> <button id="cancel">Do not pay</button></p>
  <p id="status" role="status"></p>
</main>
<script nonce="${nonce}">${OKX_PAGE_SCRIPT}</script>
</body>
</html>
`;
}

/** Plain old JavaScript: it runs in whatever browser the user has. */
export const OKX_PAGE_SCRIPT = `
'use strict';
(function () {
  var element = function (id) { return document.getElementById(id); };
  var sign = element('sign'), cancel = element('cancel'), status = element('status');
  var payment = JSON.parse(element('payment').dataset.payment);
  var announced;
  window.addEventListener('eip6963:announceProvider', function (event) {
    if (event.detail && event.detail.info && event.detail.info.rdns === 'com.okex.wallet')
      announced = event.detail.provider;
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));

  // X Layer has a second way to write the same address.
  var plain = function (address) { return String(address).toLowerCase().replace(/^xko/, '0x'); };
  var say = function (text) { status.textContent = text; };
  var done = function (text) { say(text); sign.disabled = cancel.disabled = true; };
  var gone = 'DeepCode is no longer waiting here. Look there for what became of this payment.';

  async function send(action, body) {
    var answer;
    try {
      answer = await fetch(action, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
    } catch (error) {
      throw new Error(gone);
    }
    if (answer.status === 204) return undefined;
    var value = await answer.json();
    if (!answer.ok) throw new Error(value.message);
    return value;
  }

  async function useNetwork(wallet) {
    var use = {
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: payment.chain.chainId }],
    };
    try {
      await wallet.request(use);
    } catch (error) {
      if (!error || error.code !== 4902) throw error;
      await wallet.request({ method: 'wallet_addEthereumChain', params: [payment.chain] });
      // Adding a network does not have to select it.
      await wallet.request(use);
    }
  }

  sign.addEventListener('click', async function () {
    sign.disabled = true;
    say('Continue in OKX Wallet.');
    try {
      var wallet = announced || window.okxwallet;
      if (!wallet)
        throw new Error('OKX Wallet was not found in this browser. Install or enable the extension and reload this page, or open its address in the browser that has it.');
      var accounts = await wallet.request({ method: 'eth_requestAccounts' });
      if (!accounts.map(plain).includes(plain(payment.payer)))
        throw new Error('OKX Wallet is using ' + accounts[0] + '. Switch it to ' + payment.payer + ' and try again.');
      await useNetwork(wallet);
      var request = await send('start');
      var signature = await wallet.request({
        method: 'eth_signTypedData_v4',
        params: [payment.payer, JSON.stringify(request.typedData)],
      });
      await send('signature', { attempt: request.attempt, signature: signature });
      done('Signed. You can close this tab and go back to DeepCode.');
    } catch (error) {
      sign.disabled = false;
      say(error && error.code === 4001
        ? 'You declined in OKX Wallet. Try again, or choose "Do not pay".'
        : (error && error.message) || 'OKX Wallet reported an error.');
    }
  });

  cancel.addEventListener('click', async function () {
    try {
      await send('cancel');
      done('Cancelled. Nothing was signed. You can close this tab.');
    } catch (error) {
      done(gone);
    }
  });
})();
`;
