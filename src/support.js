const { view } = require('./core');

function classify(o) {
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return 'CLOSED';
  if (!o.paid) return 'PAYMENT_PENDING';
  const mins = (Date.now() - new Date(o.status_since)) / 60000;
  if (o.status === 'READY' && !o.rider && mins > 2) return 'NO_RIDER';
  if (['PLACED', 'ACCEPTED'].includes(o.status) && mins > 15) return 'RESTAURANT_DELAY';
  if (o.status === 'PICKED_UP' && mins > 30) return 'TRANSIT_DELAY';
  return 'ON_TIME';
}

async function llm(messages, extra) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: process.env.LLM_MODEL || 'claude-haiku-5-5', max_tokens: 1000, messages,
      system: 'You are order support. State only facts from the tool result. Never invent a status, time or reason.',
      tools: [{ name: 'get_order', description: 'Get live data for the order in question',
        input_schema: { type: 'object', properties: {} } }], ...extra }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${await res.text()}`);
  return res.json();
}

module.exports = async ({ order_id, question }, user) => {
  // ownership is checked by view(); the model never chooses which order to read
  const order = await view(order_id, user);
  const delay_reason = classify(order);
  let answer = `Your order is ${order.status}. ` +
    (order.eta_minutes != null ? `Estimated ${order.eta_minutes} minutes. ` : '') +
    `Delay check: ${delay_reason}.`;
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      const messages = [{ role: 'user', content: question }];
      const first = await llm(messages, { tool_choice: { type: 'tool', name: 'get_order' } });
      const call = first.content.find((c) => c.type === 'tool_use');
      messages.push({ role: 'assistant', content: first.content }, { role: 'user', content: [
        { type: 'tool_result', tool_use_id: call.id, content: JSON.stringify({ ...order, delay_reason }) }] });
      const second = await llm(messages);
      answer = second.content.filter((c) => c.type === 'text').map((c) => c.text).join('') || answer;
    } catch (e) { console.error(e.message); }
  }
  return { answer, status: order.status, eta_minutes: order.eta_minutes, delay_reason };
};
