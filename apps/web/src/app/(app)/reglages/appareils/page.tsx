/**
 * Page « Appareils connectés » (réglages, étape 3d) : liste des appareils du
 * compte, déconnexion d'un autre appareil, et ajout d'un appareil par QR
 * code (ADR 0047).
 *
 * Gardes : session (et étape MFA) exigée, puis jeu de clés publié et appareil
 * vérifié (sinon renvoi vers « /bienvenue/cles ») : la RLS ne montre les
 * autres appareils du compte qu'à un appareil vérifié, et seule une session
 * vérifiée peut en déconnecter un autre. Toutes les décisions sont prises par
 * les actions serveur et la base ; la page n'affiche que l'état.
 *
 * Aucune donnée de session ne part vers le navigateur : seulement le nom de
 * l'appareil, son état et des dates déjà formatées dans le fuseau du compte.
 */
import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { listAccountDevices } from '../../../../features/devices/application/device-management';
import {
  DeviceList,
  type DeviceListItem,
} from '../../../../features/devices/interface/components/device-list';
import { createDeviceDependencies } from '../../../../features/devices/interface/composition';
import { DeviceTransferSource } from '../../../../features/keys/interface/components/device-transfer-source';
import { requireReadyPage } from '../../../../features/keys/interface/page-guards';
import { startEarly } from '../../../../server/start-early';
import { PageHeader } from '../../../../ui/page-header';

/** Titre de l'onglet. */
export const metadata: Metadata = { title: 'Appareils connectés · Lueur' };

/**
 * Erreur levée quand les appareils ne peuvent pas être lus (refus fermé).
 * Non exportée : un fichier de page Next.js n'accepte que ses exports réservés.
 */
class DeviceListUnavailableError extends Error {
  public constructor() {
    super('Appareils indisponibles.');
    this.name = 'DeviceListUnavailableError';
  }
}

/**
 * Formate une date pour l'affichage, dans le fuseau du compte.
 *
 * @param date - Date du serveur.
 * @param timezone - Fuseau IANA du profil.
 * @returns Par exemple « 30 nov. 2026, 09:12 ».
 */
function formatDate(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('fr-FR', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: timezone,
  }).format(date);
}

/**
 * Page serveur des appareils connectés.
 *
 * @returns La page.
 * @throws {MfaStateUnavailableError} si l'état de la MFA ne peut pas être lu.
 * @throws {KeyStatusUnavailableError} si l'état des clés ne peut pas être lu.
 * @throws {DeviceListUnavailableError} si les appareils ne peuvent pas être lus.
 */
export default async function DevicesSettingsPage(): Promise<ReactNode> {
  // Session, étape MFA, clés et appareil, lus ensemble (ADR 0034) ; pas
  // d'exigence de pseudo sur cette page.
  // Données demandées pendant la garde, lues seulement après elle (ADR 0034).
  const devices = startEarly(listAccountDevices(await createDeviceDependencies()));
  const { mfa, session } = await requireReadyPage({ requirePseudo: false });
  const result = await devices;
  if (result.outcome !== 'listed') {
    // La page a déjà vérifié la session et la MFA : tout autre refus est une
    // panne (refus fermé, sans détail).
    throw new DeviceListUnavailableError();
  }
  const items: DeviceListItem[] = result.devices.map((device) => ({
    id: device.id,
    name: device.name,
    verified: device.verified,
    current: device.current,
    lastSeenLabel: formatDate(device.lastSeenAt, result.timezone),
    createdLabel: formatDate(device.createdAt, result.timezone),
  }));
  return (
    <main className="auth-page">
      <PageHeader
        title="Appareils connectés"
        back={{ href: '/espace', label: 'Retour aux réglages' }}
      />
      <p>
        Les navigateurs connectés à votre compte. Déconnectez ceux que vous ne reconnaissez pas :
        ils perdent l’accès tout de suite, et un email vous le confirme.
      </p>
      <DeviceList devices={items} mfaEnabled={mfa.knownFactorId !== null} />
      {/* Ajout d'un appareil par QR code (ADR 0047) : la page n'est servie
          qu'à un appareil vérifié, seul autorisé à transmettre les clés. */}
      <DeviceTransferSource userId={session.userId} />
    </main>
  );
}
