/**
 * Page « Réglages > Notifications » (étape 7b-1, ADR 0020, D4) : recevoir ou
 * non un email le jour où une case s'ouvre ; depuis l'étape 7b-2 (ADR 0021),
 * activer les notifications web push sur cet appareil (bloc « Sur cet
 * appareil », affiché seulement si le serveur a des clés VAPID valides, D5).
 *
 * Ordre (ADR 0030, D2) : le bloc « Sur cet appareil » vient en premier, car
 * le push est le canal principal ; l'option email suit, présentée comme un
 * secours (la base ne l'envoie qu'aux comptes sans abonnement web push).
 *
 * Gardes : session (et étape MFA), pseudo choisi (sinon « /bienvenue »), puis
 * jeu de clés publié et appareil vérifié (la fonction d'écriture refuse un
 * appareil non vérifié). La préférence est lue sous RLS (son profil
 * seulement).
 */
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { requireSignedInPage } from '../../../../features/auth/interface/page-guards';
import { requireVerifiedDevicePage } from '../../../../features/keys/interface/page-guards';
import { readNotificationSettings } from '../../../../features/notifications/application/settings';
import { NotificationSettingsForm } from '../../../../features/notifications/interface/components/notification-settings-form';
import { PushDeviceForm } from '../../../../features/notifications/interface/components/push-device-form';
import {
  createSettingsDependencies,
  vapidSigner,
} from '../../../../features/notifications/interface/composition';
import { getServerEnvironment } from '../../../../server/config/environment';
import { PageHeader } from '../../../../ui/page-header';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Notifications · Lueur' };

/**
 * Erreur levée quand les préférences ne peuvent pas être lues (refus fermé).
 * Non exportée : un fichier de page Next.js n'accepte que ses exports réservés.
 */
class NotificationSettingsUnavailableError extends Error {
  public constructor() {
    super('Préférences indisponibles.');
    this.name = 'NotificationSettingsUnavailableError';
  }
}

/**
 * Page serveur des préférences de notification.
 *
 * @returns La page.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu.
 * @throws {NotificationSettingsUnavailableError} si les préférences ne peuvent pas être lues.
 */
export default async function NotificationSettingsPage(): Promise<ReactNode> {
  const { session, pseudo } = await requireSignedInPage();
  if (pseudo === null) {
    redirect('/bienvenue');
  }
  await requireVerifiedDevicePage(session);
  const result = await readNotificationSettings(await createSettingsDependencies());
  const environment = getServerEnvironment();
  // Émetteur VAPID : absent si le push n'est pas configuré ou ses clés invalides.
  const vapid = vapidSigner();
  if (result.outcome !== 'found') {
    throw new NotificationSettingsUnavailableError();
  }
  return (
    <main className="auth-page">
      <PageHeader title="Notifications" back={{ href: '/espace', label: 'Retour aux réglages' }} />
      <p>
        Le jour où une case d’un calendrier que l’on vous a offert s’ouvre, Lueur peut vous prévenir
        sur cet appareil, ou par email si aucun appareil n’est prévenu.
      </p>
      {/* Web push (7b-2) : seulement si le serveur a des clés VAPID. La clé
          publique et l'origine de test ne sont pas des secrets. En premier :
          c'est le moyen principal, l'email n'est qu'un secours (ADR 0030). */}
      {vapid === null ? null : (
        <PushDeviceForm
          vapidPublicKey={vapid.publicKey}
          testOrigin={environment.LUEUR_PUSH_TEST_ORIGIN ?? null}
        />
      )}
      <NotificationSettingsForm notifyByEmail={result.settings.notifyByEmail} />
    </main>
  );
}
