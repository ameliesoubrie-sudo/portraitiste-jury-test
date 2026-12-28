// Mails de résultats aux candidats du Portraitiste de France
// modes : apercu (HTML d'un dossier), test (envoi à une adresse de test), envoyer (tous les dossiers pas encore servis), auto (appel programmé)
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const f = (n: number | null, d: number) => (n == null ? "-" : n.toFixed(d).replace(".", ","));
const COURT: Record<number, string> = { 1: "Impact / créativité", 2: "Lumière", 3: "Composition", 4: "Gestuelle / émotion", 5: "Traitement / tirage" };
const TITRES: Record<string, string> = { pdf: "Portraitiste de France", ho: "Portraitiste de France Honneur", ex: "Portraitiste de France Excellence" };

type Dossier = { id: string; numero: number; numero_candidat: string | null; nom_candidat: string | null; prenom: string | null; email: string | null; disqualifie: boolean; motif_disqualification: string | null };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const { code, mode, dossier_id, email_test } = await req.json();
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: estAdmin } = await db.rpc("_est_admin", { p_code: String(code || "") });
    if (!estAdmin) return json({ error: "Accès réservé à l'administration" }, 403);

    const { data: params } = await db.from("parametres").select("cle,valeur");
    const P = Object.fromEntries((params || []).map((p) => [p.cle, p.valeur]));
    if (mode === "auto") {
      const quand = P.mail_date_envoi ? new Date(P.mail_date_envoi) : null;
      if (!quand || isNaN(+quand) || quand > new Date()) return json({ ok: true, rien: "pas encore l'heure" });
    }

    // ---------- calcul des résultats de tous les dossiers ----------
    // photos lues par pages de 1000 (plus de 4 000 photos pour 335 dossiers)
    const photos: { id: string; dossier_id: string; numero: number }[] = [];
    for (let from = 0; ; from += 1000) {
      const { data } = await db.from("photos").select("id,dossier_id,numero").not("numero", "is", null).order("id").range(from, from + 999);
      if (!data?.length) break;
      photos.push(...data);
      if (data.length < 1000) break;
    }
    const [{ data: dossiers }, { data: criteres }, { data: sujets }, { data: modeles }] = await Promise.all([
      db.from("dossiers").select("id,numero,numero_candidat,nom_candidat,prenom,email,disqualifie,motif_disqualification,tour2").order("numero"),
      db.from("criteres").select("numero,nom").order("numero"),
      db.from(P.sujets_test === "2025" ? "sujets_2025" : "sujets").select("numero,intitule"),
      db.from("modeles_mails").select("type,sujet,corps"),
    ]);
    const notes: { photo_id: string; critere: number; valeur: number; tour: number }[] = [];
    for (let from = 0; ; from += 1000) {
      const { data } = await db.from("notes").select("photo_id,critere,valeur,tour").order("photo_id").order("juge_id").order("critere").order("tour").range(from, from + 999);
      if (!data?.length) break;
      notes.push(...data.map((n) => ({ ...n, valeur: Number(n.valeur) })));
      if (data.length < 1000) break;
    }
    // deuxième jugement : pour un dossier rejugé qui a des notes du 2e jugement, seules celles-ci comptent
    const dossierDe: Record<string, string> = {}; for (const p of photos) dossierDe[p.id] = p.dossier_id;
    const rejuges = new Set(((dossiers || []) as { id: string; tour2?: boolean }[]).filter((d) => d.tour2).map((d) => d.id));
    const avecT2 = new Set<string>(); for (const n of notes) if (Number(n.tour) === 2) avecT2.add(dossierDe[n.photo_id]);
    const tourRetenu = (photoId: string) => { const d = dossierDe[photoId]; return rejuges.has(d) && avecT2.has(d) ? 2 : 1; };
    const parPhotoCrit: Record<string, Record<number, number[]>> = {};
    for (const n of notes) { if ((Number(n.tour) || 1) !== tourRetenu(n.photo_id)) continue; ((parPhotoCrit[n.photo_id] ||= {})[n.critere] ||= []).push(n.valeur); }

    const res: Record<string, { lignes: { numero: number; sujet: string; crit: (number | null)[]; total: number | null }[]; moyenne: number | null; min: number | null; m18: number | null; m912: number | null; titre: string | null }> = {};
    for (const d of (dossiers || []) as Dossier[]) {
      const ps = photos.filter((p) => p.dossier_id === d.id).sort((a, b) => a.numero - b.numero);
      const lignes = ps.map((p) => {
        const crit = (criteres || []).map((c) => mean(parPhotoCrit[p.id]?.[c.numero] || []));
        const total = crit.every((x) => x != null) ? (crit as number[]).reduce((a, b) => a + b, 0) : null;
        return { numero: p.numero, sujet: (sujets || []).find((s) => s.numero === p.numero)?.intitule || "", crit, total };
      });
      const tots = lignes.map((l) => l.total);
      const complet = lignes.length === 12 && tots.every((t) => t != null);
      const moyenne = complet ? mean(tots as number[]) : null;
      const min = complet ? Math.min(...(tots as number[])) : null;
      const moy = (a: number, b: number) => (complet ? mean(lignes.filter((l) => l.numero >= a && l.numero <= b).map((l) => l.total!)) : null);
      let titre: string | null = null;
      if (moyenne != null && !d.disqualifie) titre = moyenne >= 16 && min! >= 12 ? "ex" : moyenne >= 14 && min! >= 12 ? "ho" : moyenne >= 12 && min! >= 9 ? "pdf" : null;
      res[d.id] = { lignes, moyenne, min, m18: moy(1, 8), m912: moy(9, 12), titre };
    }
    const meilleur = (cle: "moyenne" | "m18" | "m912", seulementTitres: boolean) => {
      let best: string | null = null, v = -1;
      for (const d of (dossiers || []) as Dossier[]) {
        const r = res[d.id]; if (d.disqualifie || r[cle] == null || (seulementTitres && !r.titre)) continue;
        if (r[cle]! > v) { v = r[cle]!; best = d.id; }
      }
      return best;
    };
    const major = meilleur("moyenne", true), tisserand = meilleur("m18", false), coeur = meilleur("m912", false);

    // ---------- construction du mail ----------
    const modele = (t: string) => (modeles || []).find((m) => m.type === t)!;
    const construire = (d: Dossier) => {
      const r = res[d.id];
      const type = d.disqualifie ? "disqualifie" : r.titre ? "titre" : "non_admis";
      const m = modele(type);
      const dist: string[] = [];
      if (d.id === major) dist.push("le titre de **Major** de la promotion");
      if (d.id === tisserand) dist.push("le **Prix Norbert Tisserand**");
      if (d.id === coeur) dist.push("le **Prix Cœur à Cœur**");
      const vars: Record<string, string> = {
        prenom: d.prenom || "", nom: d.nom_candidat || "", numero: d.numero_candidat || String(d.numero),
        moyenne: f(r.moyenne, 3), titre: r.titre ? TITRES[r.titre] : "", motif: d.motif_disqualification || "un manquement au règlement",
        distinctions: dist.length ? `\n\nVous recevez également ${dist.length > 1 ? dist.slice(0, -1).join(", ") + " et " + dist[dist.length - 1] : dist[0]}.` : "",
      };
      const remplir = (t: string) => t.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
      const sujet = remplir(m.sujet);
      const corpsHtml = esc(m.corps).replace(/\{(\w+)\}/g, (_, k) => esc(vars[k] ?? "")).split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px">${p.replace(/\n/g, "<br>").replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")}</p>`).join("");
      const tableau = `<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:13px;margin:6px 0 10px">
        <tr style="background:#f4f1ec">${["Photo", ...(criteres || []).map((c) => COURT[c.numero] || c.nom), "Total"].map((h, i) => `<th style="padding:8px 6px;text-align:${i ? "center" : "left"};font-weight:600;font-size:11px;color:#655244">${esc(h)}</th>`).join("")}</tr>
        ${r.lignes.map((l) => `<tr style="border-bottom:1px solid #eee"><td style="padding:7px 6px">${l.numero}. ${esc(l.sujet)}</td>${l.crit.map((c) => `<td style="padding:7px 6px;text-align:center">${f(c, 1)}</td>`).join("")}<td style="padding:7px 6px;text-align:center;font-weight:700">${f(l.total, 1)}</td></tr>`).join("")}
      </table>
      <p style="margin:6px 0 4px;font-size:15px"><b>Moyenne générale de votre dossier : ${f(r.moyenne, 3)}/20</b></p>
      <p style="margin:0 0 18px;font-size:12px;color:#727F87">Chaque critère est noté sur 4 points : 0 très faible, 1 faible, 2 moyen, 3 bien, 4 très bien.</p>`;
      const bande = `<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse"><tr>${["#E05722", "#F8B135", "#9BC55E", "#655244", "#8BCDC6"].map((c) => `<td style="height:8px;background:${c}"></td>`).join("")}</tr></table>`;
      const html = `<!doctype html><html><body style="margin:0;background:#f6f4f1">
      <div style="max-width:660px;margin:0 auto;background:#fff;font-family:Arial,Helvetica,sans-serif;color:#231f1c;font-size:15px;line-height:1.55">
        ${bande}
        <div style="padding:28px 32px 8px"><div style="font-size:12px;letter-spacing:.08em;color:#727F87;text-transform:uppercase">Fédération Française de la Photographie et des Métiers de l'Image</div>
          <div style="font-size:24px;font-weight:800;margin-top:6px">PORTRAITISTE DE FRANCE <span style="color:#E05722">2027</span></div>
          <div style="font-size:13px;color:#727F87;margin-top:4px">Numéro de candidat : ${esc(vars.numero)}</div></div>
        <div style="padding:18px 32px 0">${corpsHtml}</div>
        <div style="padding:0 32px">${tableau}</div>
        <div style="padding:0 32px 26px"><table cellpadding="0" cellspacing="0" style="width:100%"><tr>
          <td style="vertical-align:top;padding-right:10px"><b>${esc(P.president_jury || "")}</b><br><span style="color:#727F87">Président du jury</span></td>
          <td style="vertical-align:top"><b>${esc(P.presidente_nationale || "")}</b><br><span style="color:#727F87">Présidente nationale FFPMI</span></td></tr></table></div>
        <div style="padding:14px 32px;font-size:11px;color:#727F87;text-align:center;border-top:1px solid #eee">Fédération Française de la Photographie et des Métiers de l'Image<br>13 rue Sainte-Ursule, 31000 Toulouse - secretariat@ffpmi.eu - metiersdelimage.fr</div>
        ${bande}
      </div></body></html>`;
      return { type, sujet, html, complet: r.moyenne != null };
    };

    const trouver = (id: string) => (dossiers || []).find((d) => d.id === id) as Dossier | undefined;
    if (mode === "apercu") {
      const d = trouver(dossier_id); if (!d) return json({ error: "Dossier introuvable" }, 404);
      const m = construire(d);
      return json({ ...m, email: d.email });
    }

    // ---------- envoi ----------
    const host = Deno.env.get("SMTP_HOST"), user = Deno.env.get("SMTP_USER"), pass = Deno.env.get("SMTP_PASS");
    const port = Number(Deno.env.get("SMTP_PORT") || "465");
    if (!host || !user || !pass) return json({ error: "Le serveur d'envoi n'est pas encore configuré (secrets SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS)" }, 500);
    const client = new SMTPClient({ connection: { hostname: host, port, tls: port === 465, auth: { username: user, password: pass } } });
    const expediteur = `${P.mail_nom_expediteur || "FFPMI"} <${P.mail_expediteur || user}>`;
    const envoyer = async (d: Dossier, a: string, test: boolean) => {
      const m = construire(d);
      try {
        await client.send({ from: expediteur, to: a, subject: (test ? "[TEST] " : "") + m.sujet, html: m.html, content: "auto" });
        await db.from("envois_mails").insert({ dossier_id: d.id, type: m.type, email: a, sujet: m.sujet, statut: "envoye", test });
        return true;
      } catch (e) {
        await db.from("envois_mails").insert({ dossier_id: d.id, type: m.type, email: a, sujet: m.sujet, statut: "erreur", erreur: String((e as Error)?.message || e), test });
        return false;
      }
    };

    if (mode === "test") {
      const d = trouver(dossier_id); if (!d || !email_test) { await client.close(); return json({ error: "Dossier ou adresse de test manquant" }, 400); }
      const ok = await envoyer(d, String(email_test).trim(), true); await client.close();
      return ok ? json({ ok: true }) : json({ error: "Échec de l'envoi : voir l'historique" }, 500);
    }

    if (mode === "envoyer" || mode === "auto") {
      const { data: deja } = await db.from("envois_mails").select("dossier_id").eq("test", false).eq("statut", "envoye");
      const faits = new Set((deja || []).map((x) => x.dossier_id));
      let ok = 0, ko = 0, sans = 0;
      for (const d of (dossiers || []) as Dossier[]) {
        if (faits.has(d.id)) continue;
        if (!d.email || res[d.id].moyenne == null) { sans++; continue; }
        (await envoyer(d, d.email, false)) ? ok++ : ko++;
      }
      await client.close();
      return json({ ok: true, envoyes: ok, erreurs: ko, ignores: sans });
    }
    await client.close();
    return json({ error: "Mode inconnu" }, 400);
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
