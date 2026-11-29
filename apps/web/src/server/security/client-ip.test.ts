/**
 * Tests du sujet IP des compteurs de tentatives et du journal.
 *
 * Règles protégées :
 * - sans proxy de confiance, `X-Forwarded-For` est ignoré (un client
 *   choisirait librement son « IP » pour échapper au verrou) ;
 * - avec un proxy de confiance, seule la DERNIÈRE valeur compte (celle que le
 *   proxy a ajoutée), les précédentes venant du client ;
 * - une IPv6 est ramenée à son /64 (sinon 2^64 essais par attaquant) ;
 * - une IPv4 encapsulée compte comme l'IPv4 elle-même ;
 * - toute valeur qui n'est pas une IP donne « unknown ».
 */
import { describe, expect, it } from 'vitest';

import { normalizeClientIp, resolveClientIp, UNKNOWN_CLIENT_IP } from './client-ip';

describe('resolveClientIp', () => {
  it('ignore X-Forwarded-For sans proxy de confiance', () => {
    expect(resolveClientIp('203.0.113.7', false)).toBe(UNKNOWN_CLIENT_IP);
  });

  it('donne « unknown » sans en-tête, même derrière un proxy de confiance', () => {
    expect(resolveClientIp(null, true)).toBe(UNKNOWN_CLIENT_IP);
  });

  it('prend la dernière valeur, ajoutée par le proxy, et non celle choisie par le client', () => {
    expect(resolveClientIp('198.51.100.9, 203.0.113.7', true)).toBe('203.0.113.7');
    expect(resolveClientIp('1.1.1.1,2.2.2.2,  203.0.113.7  ', true)).toBe('203.0.113.7');
  });

  it('donne « unknown » si la dernière valeur est invalide, même si une précédente est valide', () => {
    expect(resolveClientIp('203.0.113.7, pas-une-ip', true)).toBe(UNKNOWN_CLIENT_IP);
    expect(resolveClientIp('203.0.113.7,', true)).toBe(UNKNOWN_CLIENT_IP);
  });

  it('prend la N-ième valeur depuis la fin derrière N proxys de confiance', () => {
    // Arrange : client, puis deux proxys qui complètent l'en-tête.
    const header = '6.6.6.6, 203.0.113.7, 10.0.0.2';

    // Assert
    expect(resolveClientIp(header, true, 1)).toBe('10.0.0.2');
    expect(resolveClientIp(header, true, 2)).toBe('203.0.113.7');
    expect(resolveClientIp(header, true, 3)).toBe('6.6.6.6');
  });

  it('donne « unknown » quand l’en-tête compte moins de valeurs que de proxys', () => {
    expect(resolveClientIp('203.0.113.7', true, 2)).toBe(UNKNOWN_CLIENT_IP);
  });

  it('normalise une IPv6 en /64', () => {
    expect(resolveClientIp('2001:db8:1:2:3:4:5:6', true)).toBe('2001:0db8:0001:0002::/64');
  });

  it('a « unknown » pour valeur du sujet inconnu', () => {
    expect(UNKNOWN_CLIENT_IP).toBe('unknown');
  });
});

describe('normalizeClientIp', () => {
  it('garde une IPv4 telle quelle, sans espaces', () => {
    expect(normalizeClientIp(' 192.0.2.1 ')).toBe('192.0.2.1');
  });

  it('ramène deux adresses du même /64 au même sujet', () => {
    expect(normalizeClientIp('2001:db8:aa:bb::1')).toBe(
      normalizeClientIp('2001:db8:aa:bb:ffff::9'),
    );
  });

  it('distingue deux /64 différents', () => {
    expect(normalizeClientIp('2001:db8:aa:bb::1')).not.toBe(normalizeClientIp('2001:db8:aa:bc::1'));
  });

  it.each([
    ['2001:DB8::1', '2001:0db8:0000:0000::/64'],
    ['::1', '0000:0000:0000:0000::/64'],
    ['fe80::1', 'fe80:0000:0000:0000::/64'],
    ['2001:db8:1:2::', '2001:0db8:0001:0002::/64'],
    ['2001:0db8:0001:0002:0003:0004:0005:0006', '2001:0db8:0001:0002::/64'],
  ])('développe et met en minuscules %j', (input, expected) => {
    expect(normalizeClientIp(input)).toBe(expected);
  });

  it.each([
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['::FFFF:198.51.100.200', '198.51.100.200'],
    ['::ffff:c000:0201', '192.0.2.1'],
  ])('compte l’IPv4 encapsulée %j comme l’IPv4 elle-même', (input, expected) => {
    expect(normalizeClientIp(input)).toBe(expected);
  });

  it('ne confond pas une IPv6 qui contient une IPv4 hors du préfixe ::ffff:0:0/96', () => {
    expect(normalizeClientIp('64:ff9b::192.0.2.1')).toBe('0064:ff9b:0000:0000::/64');
  });

  it('retire les crochets et la zone d’une IPv6', () => {
    expect(normalizeClientIp('[2001:db8::1]')).toBe('2001:0db8:0000:0000::/64');
    expect(normalizeClientIp('fe80::1%eth0')).toBe('fe80:0000:0000:0000::/64');
    expect(normalizeClientIp('[fe80::1%25eth0]')).toBe('fe80:0000:0000:0000::/64');
  });

  it.each([
    '',
    'unknown',
    'localhost',
    '256.0.0.1',
    '192.0.2',
    '192.0.2.1:8080',
    '[192.0.2.1]:8080',
    '2001:db8::1::2',
    '2001:db8:g::1',
    '<script>',
    '192.0.2.1 203.0.113.7',
  ])('donne « unknown » pour %j', (input) => {
    expect(normalizeClientIp(input)).toBe(UNKNOWN_CLIENT_IP);
  });
});
