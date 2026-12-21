/**
 * Page « Compte supprimé » (ADR 0049, D2) : arrivée après la suppression du
 * compte, publique et fixe.
 *
 * Pourquoi publique : la session n'existe plus ; une page connectée
 * renverrait vers la connexion sans rien confirmer. Elle n'affiche aucune
 * donnée du compte (ni pseudo, ni email) et ne lit aucune valeur de l'URL
 * autre que le marqueur fixe `local=incomplet`, jamais affiché tel quel.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

/** Titre de l'onglet ; la page n'a pas à être indexée. */
export const metadata: Metadata = {
  title: 'Compte supprimé · Lueur',
  robots: { index: false, follow: false },
};

/** Propriétés de la page. */
interface AccountDeletedPageProps {
  /** Paramètres de l'URL. */
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Page publique de confirmation de la suppression du compte.
 *
 * @param props - Voir `AccountDeletedPageProps`.
 * @returns La page de confirmation.
 */
export default async function AccountDeletedPage({
  searchParams,
}: AccountDeletedPageProps): Promise<ReactNode> {
  const { local } = await searchParams;
  return (
    <main className="auth-page">
      <h1>Votre compte a été supprimé</h1>
      <p>
        Votre compte, vos calendriers, vos photos et vos contacts ont été effacés. Un email de
        confirmation est envoyé à votre adresse.
      </p>
      <p>
        Les fichiers chiffrés sont retirés de nos serveurs dans les heures qui suivent, et des
        sauvegardes de l’hébergeur sous 30 jours au plus.
      </p>
      {local === 'incomplet' ? (
        <p className="auth-form__message auth-form__message--error" role="alert">
          Les données de Lueur gardées par ce navigateur n’ont pas toutes pu être effacées. Effacez
          les données du site dans les réglages de votre navigateur.
        </p>
      ) : null}
      <p>
        Si vous utilisiez Lueur sur d’autres appareils, effacez-y les données du site dans les
        réglages du navigateur : vos clés y sont encore gardées, même si elles ne servent plus à
        rien.
      </p>
      <p>Merci d’avoir utilisé Lueur.</p>
      <p>
        <Link href="/">Retour à l’accueil</Link>
      </p>
    </main>
  );
}
