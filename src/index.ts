import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { analytics, getSummary, getAllTransactions, exportToCSV } from '@lucid-agents/analytics';
import { z } from 'zod';

const TVMAZE_BASE = 'https://api.tvmaze.com';

const agent = await createAgent({
  name: 'tv-schedule-intel',
  version: '1.0.0',
  description: 'Real-time TV schedule, show data, and episode info powered by TVMaze. Useful for content agents, social bots, and entertainment recommendations.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .use(analytics())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch real data from TVMaze ===
async function fetchJSON(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`TVMaze API error: ${response.status}`);
  return response.json();
}

function formatDate(date?: string): string {
  if (date) return date;
  const now = new Date();
  return now.toISOString().split('T')[0];
}

// === FREE ENDPOINT: Today's schedule overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of today\'s US TV schedule - try before you buy',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const today = formatDate();
    const schedule = await fetchJSON(`${TVMAZE_BASE}/schedule?country=US&date=${today}`);
    
    // Group by network and get highlights
    const shows = schedule.slice(0, 20).map((ep: any) => ({
      show: ep.show?.name,
      episode: ep.name,
      time: ep.airtime,
      network: ep.network?.name || ep.webChannel?.name || 'Streaming',
      season: ep.season,
      number: ep.number,
    }));
    
    return {
      output: {
        date: today,
        totalAirings: schedule.length,
        highlights: shows,
        fetchedAt: new Date().toISOString(),
        dataSource: 'TVMaze API (live)',
      }
    };
  },
});

// === PAID ENDPOINT 1 ($0.001): Show search ===
addEntrypoint({
  key: 'search',
  description: 'Search for TV shows by name',
  input: z.object({
    query: z.string().describe('Show name to search for'),
    limit: z.number().optional().default(10).describe('Max results to return'),
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const results = await fetchJSON(`${TVMAZE_BASE}/search/shows?q=${encodeURIComponent(ctx.input.query)}`);
    
    const shows = results.slice(0, ctx.input.limit).map((r: any) => ({
      id: r.show.id,
      name: r.show.name,
      type: r.show.type,
      language: r.show.language,
      genres: r.show.genres,
      status: r.show.status,
      premiered: r.show.premiered,
      rating: r.show.rating?.average,
      network: r.show.network?.name || r.show.webChannel?.name,
      summary: r.show.summary?.replace(/<[^>]*>/g, '').slice(0, 200),
      score: r.score,
    }));
    
    return { output: { query: ctx.input.query, count: shows.length, shows } };
  },
});

// === PAID ENDPOINT 2 ($0.002): Show details ===
addEntrypoint({
  key: 'show-details',
  description: 'Get detailed info about a specific show by ID',
  input: z.object({
    showId: z.number().describe('TVMaze show ID'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const [show, cast] = await Promise.all([
      fetchJSON(`${TVMAZE_BASE}/shows/${ctx.input.showId}`),
      fetchJSON(`${TVMAZE_BASE}/shows/${ctx.input.showId}/cast`).catch(() => []),
    ]);
    
    return {
      output: {
        id: show.id,
        name: show.name,
        type: show.type,
        language: show.language,
        genres: show.genres,
        status: show.status,
        runtime: show.runtime,
        averageRuntime: show.averageRuntime,
        premiered: show.premiered,
        ended: show.ended,
        rating: show.rating?.average,
        network: show.network?.name || show.webChannel?.name,
        country: show.network?.country?.name || show.webChannel?.country?.name,
        officialSite: show.officialSite,
        schedule: show.schedule,
        summary: show.summary?.replace(/<[^>]*>/g, ''),
        imdbId: show.externals?.imdb,
        cast: cast.slice(0, 10).map((c: any) => ({
          actor: c.person?.name,
          character: c.character?.name,
        })),
      }
    };
  },
});

// === PAID ENDPOINT 3 ($0.002): Episode guide ===
addEntrypoint({
  key: 'episodes',
  description: 'Get full episode list for a show',
  input: z.object({
    showId: z.number().describe('TVMaze show ID'),
    season: z.number().optional().describe('Filter by season number'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const episodes = await fetchJSON(`${TVMAZE_BASE}/shows/${ctx.input.showId}/episodes`);
    
    let filtered = episodes;
    if (ctx.input.season) {
      filtered = episodes.filter((ep: any) => ep.season === ctx.input.season);
    }
    
    const episodeList = filtered.map((ep: any) => ({
      id: ep.id,
      season: ep.season,
      number: ep.number,
      name: ep.name,
      airdate: ep.airdate,
      runtime: ep.runtime,
      rating: ep.rating?.average,
      summary: ep.summary?.replace(/<[^>]*>/g, '').slice(0, 150),
    }));
    
    return {
      output: {
        showId: ctx.input.showId,
        totalEpisodes: episodes.length,
        filteredCount: episodeList.length,
        season: ctx.input.season || 'all',
        episodes: episodeList,
      }
    };
  },
});

// === PAID ENDPOINT 4 ($0.002): Schedule by date/country ===
addEntrypoint({
  key: 'schedule',
  description: 'Get TV schedule for a specific date and country',
  input: z.object({
    date: z.string().optional().describe('Date in YYYY-MM-DD format (defaults to today)'),
    country: z.string().optional().default('US').describe('Country code (US, GB, AU, etc.)'),
    limit: z.number().optional().default(50).describe('Max results'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const date = formatDate(ctx.input.date);
    const schedule = await fetchJSON(`${TVMAZE_BASE}/schedule?country=${ctx.input.country}&date=${date}`);
    
    const airings = schedule.slice(0, ctx.input.limit).map((ep: any) => ({
      show: ep.show?.name,
      showId: ep.show?.id,
      episode: ep.name,
      season: ep.season,
      number: ep.number,
      time: ep.airtime,
      runtime: ep.runtime,
      network: ep.network?.name || 'Unknown',
      genres: ep.show?.genres,
      rating: ep.show?.rating?.average,
    }));
    
    return {
      output: {
        date,
        country: ctx.input.country,
        totalAirings: schedule.length,
        returned: airings.length,
        schedule: airings,
      }
    };
  },
});

// === PAID ENDPOINT 5 ($0.003): Show comparison ===
addEntrypoint({
  key: 'compare',
  description: 'Compare multiple shows side by side',
  input: z.object({
    showIds: z.array(z.number()).min(2).max(5).describe('Array of TVMaze show IDs to compare'),
  }),
  price: { amount: 3000 },
  handler: async (ctx) => {
    const shows = await Promise.all(
      ctx.input.showIds.map(id => fetchJSON(`${TVMAZE_BASE}/shows/${id}`).catch(() => null))
    );
    
    const comparison = shows.filter(Boolean).map((show: any) => ({
      id: show.id,
      name: show.name,
      status: show.status,
      genres: show.genres,
      premiered: show.premiered,
      ended: show.ended,
      rating: show.rating?.average,
      runtime: show.averageRuntime || show.runtime,
      network: show.network?.name || show.webChannel?.name,
      episodeOrder: show.episodeOrder,
    }));
    
    // Calculate stats
    const ratings = comparison.map(s => s.rating).filter(Boolean);
    const avgRating = ratings.length ? (ratings.reduce((a, b) => a + b, 0) / ratings.length).toFixed(1) : null;
    
    return {
      output: {
        count: comparison.length,
        comparison,
        stats: {
          averageRating: avgRating,
          activeShows: comparison.filter(s => s.status === 'Running').length,
          endedShows: comparison.filter(s => s.status === 'Ended').length,
        },
      }
    };
  },
});

// === ANALYTICS ENDPOINTS (FREE) ===
addEntrypoint({
  key: 'analytics',
  description: 'Payment analytics summary',
  input: z.object({
    windowMs: z.number().optional().describe('Time window in ms'),
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { error: 'Analytics not available', payments: [] } };
    }
    const summary = await getSummary(tracker, ctx.input.windowMs);
    return {
      output: {
        ...summary,
        outgoingTotal: summary.outgoingTotal.toString(),
        incomingTotal: summary.incomingTotal.toString(),
        netTotal: summary.netTotal.toString(),
      }
    };
  },
});

addEntrypoint({
  key: 'analytics-transactions',
  description: 'Recent payment transactions',
  input: z.object({
    windowMs: z.number().optional(),
    limit: z.number().optional().default(50),
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { transactions: [] } };
    }
    const txs = await getAllTransactions(tracker, ctx.input.windowMs);
    return { output: { transactions: txs.slice(0, ctx.input.limit) } };
  },
});

addEntrypoint({
  key: 'analytics-csv',
  description: 'Export payment data as CSV',
  input: z.object({ windowMs: z.number().optional() }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { csv: '' } };
    }
    const csv = await exportToCSV(tracker, ctx.input.windowMs);
    return { output: { csv } };
  },
});

// === ERC-8004 Registration endpoint ===
app.get('/.well-known/erc8004.json', (c) => {
  const baseUrl = process.env.BASE_URL || 'https://tv-schedule-intel-production.up.railway.app';
  return c.json({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "tv-schedule-intel",
    description: "Real-time TV schedule, show data, and episode info. 1 free + 5 paid endpoints via x402. Useful for content agents and entertainment recommendations.",
    image: `${baseUrl}/icon.png`,
    services: [
      { name: "web", endpoint: baseUrl },
      { name: "A2A", endpoint: `${baseUrl}/.well-known/agent.json`, version: "0.3.0" }
    ],
    x402Support: true,
    active: true,
    registrations: [],
    supportedTrust: ["reputation"]
  });
});

const port = Number(process.env.PORT ?? 3000);
console.log(`TV Schedule Intel agent running on port ${port}`);

export default { port, fetch: app.fetch };
