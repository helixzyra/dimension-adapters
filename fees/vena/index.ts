import BigNumber from 'bignumber.js';
import * as sdk from '@defillama/sdk';
import type { ChainApi } from '@defillama/sdk';
import type { FetchOptions, SimpleAdapter } from '../../adapters/types';
import { getPoolFees, AaveLendingPoolConfig } from '../../helpers/aave';
import { METRIC } from '../../helpers/metrics';
import fetchURL from '../../utils/fetchURL';

// Vena is an Aave V3 fork on Fluent, so we lean on the shared aave helper for
// all the math (liquidity-index growth, flashloan, liquidation). We only have
// to patch around the fact that DefiLlama's coins API doesn't index Fluent
// WETH or sUSDnr — see PRICE_OVERRIDES below.
const pool: AaveLendingPoolConfig = {
  version: 3,
  lendingPoolProxy: '0xD6E69976C8Aea2A4075Bc637fE8881672FF14013',
  dataProvider: '0xb6eEF266933382661827E36fE3f936396e80166E',
};

const SUSDNR_VAULT = '0x50AE83DBDC44208eDa1Ef722F87Bab0FFB195Eea';
const MAINNET_WETH = 'ethereum:0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const FLUENT_USDNR = 'fluent:0xD48e565561416dE59DA1050ED70b8d75e8eF28f9';

type PriceMap = Record<string, { price: number }>;
type UsdPerTokenFn = (api: ChainApi, prices: PriceMap) => BigNumber | Promise<BigNumber>;

interface Override {
  decimals: number;
  priceFeed: string;
  usdPerToken: UsdPerTokenFn;
}

const PRICE_OVERRIDES: Record<string, Override> = {
  // Fluent WETH -> mainnet WETH price (Fluent WETH itself isn't listed on coins.llama.fi).
  ['0x927C469E58Daab257Ea60B2D8c37bEDD2a203A54'.toLowerCase()]: {
    decimals: 18,
    priceFeed: MAINNET_WETH,
    usdPerToken: (_api, prices) => new BigNumber(prices[MAINNET_WETH].price),
  },
  // sUSDnr -> getSharePrice() (USDnr per share, scaled to USDnr's 6 decimals) * USDnr USD price.
  ['0xFa9b3B45587f9fcdE14759121C3868C2733DCbf4'.toLowerCase()]: {
    decimals: 6,
    priceFeed: FLUENT_USDNR,
    usdPerToken: async (api, prices) => {
      const sharePrice = await api.call({ target: SUSDNR_VAULT, abi: 'uint256:getSharePrice' });
      return new BigNumber(sharePrice.toString()).shiftedBy(-6).times(prices[FLUENT_USDNR].price);
    },
  },
};

async function fetchOverridePrices(toTimestamp: number): Promise<PriceMap> {
  const feeds = [...new Set(Object.values(PRICE_OVERRIDES).map(o => o.priceFeed))].join(',');
  const resp = await fetchURL(`https://coins.llama.fi/prices/historical/${toTimestamp}/${feeds}`);
  return resp.coins;
}

// For each override, strip the raw token amount the aave helper added and
// re-add it as a USD value priced via our custom oracle. We do this on every
// balances object the helper writes to so dailyFees/Revenue/SupplySide all
// stay consistent.
async function applyPriceOverrides(
  options: FetchOptions,
  balancesList: sdk.Balances[],
): Promise<void> {
  const prices = await fetchOverridePrices(options.toTimestamp);

  for (const [address, override] of Object.entries(PRICE_OVERRIDES)) {
    const key = `${options.chain}:${address}`;
    const usdPerToken = await Promise.resolve(override.usdPerToken(options.api, prices));

    for (const balances of balancesList) {
      const raw = balances.getBalances()[key];
      balances.removeTokenBalance(key);
      if (!raw) continue;
      const underlying = new BigNumber(raw.toString()).shiftedBy(-override.decimals);
      balances.addUSDValue(underlying.times(usdPerToken).toNumber());
    }
  }
}

async function fetch(options: FetchOptions) {
  const dailyFees = options.createBalances();
  const dailyProtocolRevenue = options.createBalances();
  const dailySupplySideRevenue = options.createBalances();

  await getPoolFees(pool, options, {
    dailyFees,
    dailySupplySideRevenue,
    dailyProtocolRevenue,
  });

  // DefiLlama's coins API doesn't index Fluent WETH or sUSDnr, so the helper
  // silently prices them at $0. Re-price those two via custom oracles.
  await applyPriceOverrides(options, [dailyFees, dailyProtocolRevenue, dailySupplySideRevenue]);

  return {
    dailyFees,
    dailyRevenue: dailyProtocolRevenue,
    dailyProtocolRevenue,
    dailySupplySideRevenue,
  };
}

const methodology = {
  Fees: 'Include borrow interest, flashloan fee, liquidation fee and penalty paid by borrowers.',
  Revenue: 'Amount of fees go to Vena treasury.',
  SupplySideRevenue: 'Amount of fees distributed to suppliers.',
  ProtocolRevenue: 'Amount of fees go to Vena treasury.',
};

const breakdownMethodology = {
  Fees: {
    [METRIC.BORROW_INTEREST]: 'All interest paid by borrowers from all markets.',
    [METRIC.LIQUIDATION_FEES]: 'Fees from liquidation penalty and bonuses.',
    [METRIC.FLASHLOAN_FEES]: 'Flashloan fees paid by flashloan borrowers and executors.',
  },
  Revenue: {
    [METRIC.BORROW_INTEREST]: 'A portion of interest paid by borrowers from all markets.',
    [METRIC.LIQUIDATION_FEES]: 'A portion of fees from liquidation penalty and bonuses.',
    [METRIC.FLASHLOAN_FEES]: 'A portion of fees paid by flashloan borrowers and executors.',
  },
  SupplySideRevenue: {
    [METRIC.BORROW_INTEREST]: 'Amount of interest distributed to lenders from all markets.',
    [METRIC.LIQUIDATION_FEES]: 'Fees from liquidation penalty and bonuses are distributed to lenders.',
    [METRIC.FLASHLOAN_FEES]: 'Flashloan fees paid by flashloan borrowers and executors are distributed to lenders.',
  },
  ProtocolRevenue: {
    [METRIC.BORROW_INTEREST]: 'Amount of interest distributed to lenders from all markets are collected by Vena treasury.',
    [METRIC.LIQUIDATION_FEES]: 'A portion of fees from liquidation penalty and bonuses are collected by Vena treasury.',
    [METRIC.FLASHLOAN_FEES]: 'A portion of fees paid by flashloan borrowers and executors are collected by Vena treasury.',
  },
};

const adapter: SimpleAdapter = {
  version: 2,
  methodology,
  breakdownMethodology,
  adapter: {
    fluent: {
      fetch,
      start: '2026-04-23',
    },
  },
};

export default adapter;
