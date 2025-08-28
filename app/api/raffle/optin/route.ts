import { NextRequest, NextResponse } from 'next/server';
export const runtime = 'nodejs';

const SHOP = process.env.SHOP!;
const ADMIN_TOKEN = process.env.SHOPIFY_ADMIN_TOKEN!;

async function gql(query: string, variables: any = {}) {
  const r = await fetch(`https://${SHOP}/admin/api/2024-07/graphql.json`, {
    method: 'POST',
    headers: {
      'X-Shopify-Access-Token': ADMIN_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors));
  return j.data;
}

const Q_FIND_BY_EMAIL = `
  query($q:String!) {
    customers(first:1, query:$q) {
      edges { node { id email phone } }
    }
  }
`;

const Q_FIND_BY_PHONE = `
  query($q:String!) {
    customers(first:1, query:$q) {
      edges { node { id email phone } }
    }
  }
`;

const M_CREATE = `
  mutation($input: CustomerInput!) {
    customerCreate(input:$input) {
      customer { id email phone }
      userErrors { field message }
    }
  }
`;

const M_UPDATE = `
  mutation($input: CustomerInput!) {
    customerUpdate(input:$input) {
      customer { id email phone }
      userErrors { field message }
    }
  }
`;

const M_SMS = `
  mutation($input: CustomerSmsMarketingConsentUpdateInput!) {
    customerSmsMarketingConsentUpdate(input:$input) {
      customer { id smsMarketingConsent { marketingState marketingOptInLevel consentUpdatedAt } }
      userErrors { field message code }
    }
  }
`;

const Q_AFTER = `
  query($id: ID!) {
    customer(id:$id){
      email
      phone
      smsMarketingConsent { marketingState marketingOptInLevel consentUpdatedAt }
    }
  }
`;

// 0XXXXXXXXX -> +33XXXXXXXXX ; accepte aussi +33..., 0033..., etc.
function toE164(raw: string) {
  let p = raw.trim().replace(/[^\d+]/g, '');
  if (p.startsWith('00')) p = '+' + p.slice(2);
  if (p.startsWith('0') && p.length >= 10) p = '+33' + p.slice(1);
  if (!p.startsWith('+') && /^\d{8,15}$/.test(p)) p = '+' + p;
  if (!/^\+\d{8,15}$/.test(p)) return null;
  return p;
}

export async function POST(req: NextRequest) {
  try {
    const form = await req.formData();
    const email = String(form.get('email') || '').trim();
    const phoneRaw = String(form.get('phone') || '').trim();
    const consent = String(form.get('sms_consent') || '') === 'on';

    if (!email || !phoneRaw || !consent) {
      return NextResponse.json({ ok:false, error:'Ce champ est obligatoire pour participer' }, { status:400 });
    }
    const phone = toE164(phoneRaw);
    if (!phone) {
      return NextResponse.json({ ok:false, error:'Numéro invalide (attendu: +33… ou 0XXXXXXXXX)' }, { status:400 });
    }

    // 1) Trouver ou créer le client par e-mail
    const foundByEmail = await gql(Q_FIND_BY_EMAIL, { q: `email:${email}` });
    let customer = foundByEmail.customers.edges[0]?.node as { id: string; email: string; phone: string | null } | undefined;

    if (!customer) {
      const created = await gql(M_CREATE, { input: { email } });
      if (created.customerCreate.userErrors?.length) {
        console.error('customerCreate.userErrors:', created.customerCreate.userErrors);
        return NextResponse.json({ ok:false, error:'Impossible de créer le client' }, { status:500 });
      }
      customer = created.customerCreate.customer;
    }

    const customerId = customer!.id;
    const currentPhone = customer!.phone; // peut être null

    // 2) Si le téléphone soumis est différent du téléphone actuel du client :
    if (currentPhone !== phone) {
      // 2a) vérifier si ce numéro appartient déjà à un AUTRE client
      const foundByPhone = await gql(Q_FIND_BY_PHONE, { q: `phone:${phone}` });
      const owner = foundByPhone.customers.edges[0]?.node as { id: string; email: string; phone: string | null } | undefined;

      if (owner && owner.id !== customerId) {
        // Numéro déjà utilisé par un autre compte → on bloque et on renvoie une erreur au formulaire
        return NextResponse.json({
          ok: false,
          error: "Ce numéro est déjà associé à un autre compte (e-mail différent). Utilisez le numéro lié à votre compte ou contactez le support."
        }, { status:409 });
      }

      // 2b) le numéro est libre (ou déjà sur ce client) → on met à jour
      const upd = await gql(M_UPDATE, { input: { id: customerId, phone, tags: ['raffle','sms-consent'] } });
      if (upd.customerUpdate.userErrors?.length) {
        console.error('customerUpdate.userErrors:', upd.customerUpdate.userErrors);
        const msg = upd.customerUpdate.userErrors[0]?.message || 'Impossible de mettre à jour le numéro';
        return NextResponse.json({ ok:false, error: msg }, { status:400 });
      }
    } else {
      // Même numéro qu'actuel → on peut tagger au passage
      await gql(M_UPDATE, { input: { id: customerId, tags: ['raffle','sms-consent'] } });
    }

    // 3) Activer le consentement SMS
    const sms = await gql(M_SMS, {
      input: {
        customerId,
        smsMarketingConsent: {
          marketingState: "SUBSCRIBED",
          marketingOptInLevel: "SINGLE_OPT_IN"
        }
      }
    });
    if (sms.customerSmsMarketingConsentUpdate.userErrors?.length) {
      console.error('smsConsent.userErrors:', sms.customerSmsMarketingConsentUpdate.userErrors);
      const msg = sms.customerSmsMarketingConsentUpdate.userErrors[0]?.message || 'Impossible d’activer le consentement SMS';
      return NextResponse.json({ ok:false, error: msg }, { status:400 });
    }

    // 4) Relecture de l’état
    const after = await gql(Q_AFTER, { id: customerId });
    return NextResponse.json({
      ok: true,
      state: after.customer?.smsMarketingConsent?.marketingState ?? null,
      phone: after.customer?.phone ?? null
    });
  } catch (e) {
    console.error(e);
    return NextResponse.json({ ok:false, error:'Erreur serveur' }, { status:500 });
  }
}

export async function GET() {
  return NextResponse.json({ error: 'Method Not Allowed' }, { status: 405 });
}
