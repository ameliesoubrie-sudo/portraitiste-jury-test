// Sauvegarde automatique du jugement Portraitiste de France
// actions : sauvegarder (appel programmé toutes les 2 heures ou bouton), liste, lien (téléchargement d'une sauvegarde)
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const BUCKET = "sauvegardes", DOSSIER = "jugement-2027", GARDER = 150; // 150 sauvegardes = 12 jours et demi à raison d'une toutes les 2 heures

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const { code, action = "sauvegarder", nom } = await req.json();
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: estAdmin } = await db.rpc("_est_admin", { p_code: String(code || "") });
    if (!estAdmin) return json({ error: "Accès réservé à l'administration" }, 403);
    const st = db.storage.from(BUCKET);

    const lister = async () => {
      const { data, error } = await st.list(DOSSIER, { limit: 1000, sortBy: { column: "name", order: "desc" } });
      if (error) throw error;
      return (data || []).filter((f) => f.name.endsWith(".json.gz")).map((f) => ({ nom: f.name, taille: Number(f.metadata?.size || 0), date: f.created_at }));
    };

    if (action === "liste") return json({ ok: true, fichiers: await lister() });

    if (action === "lien") {
      if (!/^[\w.-]+\.json\.gz$/.test(String(nom || ""))) return json({ error: "Nom de fichier invalide" }, 400);
      const { data, error } = await st.createSignedUrl(`${DOSSIER}/${nom}`, 600, { download: true });
      if (error) throw error;
      return json({ ok: true, url: data.signedUrl });
    }

    // ---------- sauvegarde ----------
    const { data: donnees, error } = await db.rpc("_sauvegarde");
    if (error) throw error;
    const texte = JSON.stringify(donnees);
    const gz = await new Response(new Blob([texte]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
    const t = new Date(), z = (n: number) => String(n).padStart(2, "0");
    const paris = new Date(t.toLocaleString("en-US", { timeZone: "Europe/Paris" }));
    const fichier = `${paris.getFullYear()}-${z(paris.getMonth() + 1)}-${z(paris.getDate())}_${z(paris.getHours())}h${z(paris.getMinutes())}.json.gz`;
    const { error: errUp } = await st.upload(`${DOSSIER}/${fichier}`, gz, { contentType: "application/gzip", upsert: true });
    if (errUp) throw errUp;

    // on ne garde que les plus récentes
    const tous = await lister();
    const anciens = tous.slice(GARDER).map((f) => `${DOSSIER}/${f.nom}`);
    if (anciens.length) await st.remove(anciens);

    const compte = (donnees as { compte?: Record<string, number> })?.compte || {};
    await db.from("parametres").upsert({ cle: "derniere_sauvegarde", valeur: JSON.stringify({ le: t.toISOString(), fichier, octets: gz.byteLength, ...compte }) });
    return json({ ok: true, fichier, octets: gz.byteLength, compte });
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
