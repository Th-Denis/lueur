/**
 * Page « Reprendre votre inscription » (étape 3c-2), où mène le lien de
 * reprise envoyé par email quand le délai de mise en place des clés est
 * dépassé, ou quand le titulaire ne reconnaît pas les clés publiées sur son
 * compte. Depuis l'étape 8b-2 (ADR 0024, D1), la reprise est permise aussi
 * pendant l'heure d'amorçage : seuls comptent la preuve par email de moins
 * de 10 minutes et l'absence d'appareil jamais vérifié.
 *
 * Gardes : session (et étape MFA) exigée, puis renvoi vers « /espace » si
 * l'appareil est déjà vérifié (rien à reprendre). La reprise elle-même est
 * une action serveur déclenchée par un bouton ; toutes ses conditions sont
 * vérifiées en base (`public.reset_abandoned_signup`). Si l'état des clés ne
 * peut pas être lu, la page échoue (refus fermé). Décisions : ADR 0011 et
 * ADR 0024.
 */
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { requireSignedInPage } from '../../../features/auth/interface/page-guards';
import { ResumeSignup } from '../../../features/keys/interface/components/resume-signup';
import { loadKeyStatus } from '../../../features/keys/interface/page-guards';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Reprendre votre inscription · Lueur' };

/**
 * Page serveur de reprise d'une inscription abandonnée.
 *
 * @returns La page de reprise.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu
 *   (`requireSignedInPage`).
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu.
 */
export default async function ResumeSignupPage(): Promise<ReactNode> {
  const { session } = await requireSignedInPage();
  const status = await loadKeyStatus(session);
  if (status.deviceVerified) {
    redirect('/espace');
  }
  return (
    <main className="auth-page">
      <h1>Reprendre votre inscription</h1>
      <ResumeSignup userId={session.userId} />
    </main>
  );
}
