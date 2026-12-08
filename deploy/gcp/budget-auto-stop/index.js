const compute = require('@google-cloud/compute');

/**
 * Pub/Sub-triggered Cloud Function attached to a GCP Billing Budget.
 * Hard-stops the Vantage GCE VM when spend reaches or exceeds the budget threshold.
 */
exports.stopOnBudget = async (pubsubEvent) => {
  const raw = pubsubEvent?.data ? Buffer.from(pubsubEvent.data, 'base64').toString('utf8') : '{}';
  const payload = JSON.parse(raw);
  const cost = Number(payload.costAmount ?? 0);
  const budget = Number(payload.budgetAmount ?? 0);
  console.log(`Budget check: cost=${cost} / budget=${budget} ${payload.currencyCode ?? ''}`);

  if (budget > 0 && cost >= budget) {
    const project = process.env.GCP_PROJECT;
    const zone = process.env.GCP_ZONE || 'asia-south1-a';
    const instance = process.env.VANTAGE_VM || 'vantage-prod';
    const client = new compute.InstancesClient();
    console.warn(`Budget exceeded (${cost} >= ${budget}). Stopping VM ${instance} in ${zone}...`);
    await client.stop({ project, zone, instance });
    console.warn(`VM ${instance} stop requested.`);
  }
};
