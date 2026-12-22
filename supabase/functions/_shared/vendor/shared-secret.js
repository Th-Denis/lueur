// Fichier PRODUIT par `pnpm --filter @lueur/edge-functions vendor:shared-secret` : ne pas modifier.
// @lueur/crypto/shared-secret (packages/crypto/src/shared-secret.ts), en un seul fichier
// pour l'Edge Function reveal-item (ADR 0052 ; voir src/vendor-bundle.ts).
// ../../../packages/crypto/src/errors.ts
/**
* Erreur lev\u00e9e par toute fonction de `@lueur/crypto`.
*
* @example
* ```ts
* try {
*   generateCspNonce();
* } catch (error) {
*   if (error instanceof CryptoError && error.code === 'RANDOM_SOURCE_UNAVAILABLE') {
*     // Environnement incompatible : on refuse de servir la page.
*   }
* }
* ```
*/
var CryptoError = class extends Error {
	/** Code stable, utilisable pour d\u00e9cider du traitement de l'erreur. */
	code;
	/**
	* @param code - Code stable de l'erreur.
	* @param message - Description lisible, sans aucune donn\u00e9e sensible.
	*/
	constructor(code, message) {
		super(message);
		this.name = "CryptoError";
		this.code = code;
	}
};

// ../../../packages/crypto/src/shared-secret.ts
/**
* Comparaison en temps constant d'un secret partag\u00e9 entre deux serveurs
* (ADR 0052, D2 : Edge Function de r\u00e9v\u00e9lation r\u00e9serv\u00e9e au serveur du site).
*
* R\u00f4le : dire si la valeur pr\u00e9sent\u00e9e par un appelant (en-t\u00eate HTTP) est
* exactement le secret attendu, sans que le temps de r\u00e9ponse r\u00e9v\u00e8le quoi que
* ce soit du secret : ni le nombre de premiers caract\u00e8res justes (attaque
* temporelle sur une comparaison `===`), ni sa longueur.
*
* M\u00e9thode (\u00ab double HMAC \u00bb, recommand\u00e9e par l'OWASP et d\u00e9crite par Brad Hill,
* \u00ab Double HMAC Verification \u00bb, iSEC Partners, 2011) :
* 1. une cl\u00e9 HMAC-SHA-256 al\u00e9atoire et \u00e9ph\u00e9m\u00e8re est tir\u00e9e \u00e0 chaque appel ;
* 2. l'empreinte du secret attendu est calcul\u00e9e avec cette cl\u00e9 ;
* 3. `crypto.subtle.verify` recalcule l'empreinte de la valeur pr\u00e9sent\u00e9e et
*    la compare \u00e0 la premi\u00e8re, en temps constant (impl\u00e9mentation de la
*    plateforme). Les deux empreintes font toujours 32 octets : la longueur
*    du secret n'influence pas la comparaison, et la cl\u00e9 inconnue de
*    l'attaquant rend l'\u00e9ventuelle fuite temporelle du calcul inexploitable.
*
* Pourquoi l'API Web Crypto plut\u00f4t que libsodium (\u00e9cart \u00e0 la lettre de la
* r\u00e8gle 2, valid\u00e9 par Thibaut, ADR 0052 D2, pr\u00e9c\u00e9dent de l'ADR 0004) : ce
* module tourne dans le runtime Deno des Edge Functions, qui n'embarque pas
* libsodium ; le vendoriser y ajouterait plusieurs centaines de Ko de
* WebAssembly \u00e0 chaque d\u00e9marrage \u00e0 froid, pour une simple comparaison. Ce
* n'est pas une primitive maison : HMAC-SHA-256, l'al\u00e9a de la cl\u00e9 et la
* v\u00e9rification en temps constant sont fournis par la plateforme (Deno, Node,
* navigateurs), seul l'assemblage document\u00e9 ci-dessus est \u00e9crit ici.
*
* Pourquoi une entr\u00e9e s\u00e9par\u00e9e (`@lueur/crypto/shared-secret`) : l'entr\u00e9e
* principale de ce paquet n'utilise aucune API Web (elle doit fonctionner sous
* React Native) ; ce module, lui, d\u00e9pend de `crypto.subtle` et de
* `TextEncoder`. Il n'importe que `./errors` (sans aucune d\u00e9pendance) : ni
* libsodium, ni Node. Il est vendoris\u00e9 en un seul fichier dans les Edge
* Functions (`supabase/functions/_shared/vendor/shared-secret.js`).
*
* R\u00e9f\u00e9rences :
* - OWASP, comparaison en temps constant :
*   https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html
* - Web Crypto, `SubtleCrypto.verify` : https://www.w3.org/TR/WebCryptoAPI/#SubtleCrypto-method-verify
* - HMAC : RFC 2104 ; SHA-256 : FIPS 180-4.
*/
/**
* Longueur minimale du secret attendu, en caract\u00e8res.
* Pourquoi 32 : un secret tir\u00e9 au hasard en base64 de 32 caract\u00e8res porte
* environ 192 bits d'entropie, hors de port\u00e9e d'une recherche exhaustive. En
* dessous, la configuration est jug\u00e9e invalide et tout est refus\u00e9.
*/
const MIN_SHARED_SECRET_LENGTH = 32;
/**
* Longueur maximale accept\u00e9e (valeur pr\u00e9sent\u00e9e comme secret attendu), en
* caract\u00e8res. Pourquoi une borne : une valeur d\u00e9mesur\u00e9e envoy\u00e9e par un
* attaquant ne doit pas co\u00fbter un calcul d'empreinte proportionnel \u00e0 sa
* taille ; aucun secret l\u00e9gitime n'approche cette taille.
*/
const MAX_SHARED_SECRET_LENGTH = 1024;
/** Param\u00e8tres de la cl\u00e9 HMAC \u00e9ph\u00e9m\u00e8re : HMAC avec SHA-256. */
const HMAC_PARAMETERS = {
	name: "HMAC",
	hash: "SHA-256"
};
/**
* Indique si une cha\u00eene a une longueur acceptable pour un secret partag\u00e9.
*
* @param value - Cha\u00eene \u00e0 contr\u00f4ler.
* @param minimumLength - Longueur minimale exig\u00e9e.
* @returns `true` si la longueur est dans les bornes.
*/
function hasAcceptableLength(value, minimumLength) {
	return value.length >= minimumLength && value.length <= 1024;
}
/**
* Compare, en temps constant, une valeur pr\u00e9sent\u00e9e par un appelant au secret
* partag\u00e9 attendu.
*
* Refus imm\u00e9diats (sans calcul, donc hors temps constant : ils ne d\u00e9pendent
* que de la forme de la valeur pr\u00e9sent\u00e9e ou de la configuration, jamais du
* contenu du secret) :
* - valeur pr\u00e9sent\u00e9e qui n'est pas une cha\u00eene, vide ou plus longue que
*   `MAX_SHARED_SECRET_LENGTH` ;
* - secret attendu plus court que `MIN_SHARED_SECRET_LENGTH` ou plus long que
*   `MAX_SHARED_SECRET_LENGTH` : configuration invalide, \u00e9chec ferm\u00e9.
*
* Aucune valeur n'est journalis\u00e9e ni incluse dans une erreur (r\u00e8gle 5).
*
* @param presented - Valeur re\u00e7ue (par exemple un en-t\u00eate HTTP, `null` s'il
*   est absent) ; de type inconnu, car elle vient de l'ext\u00e9rieur.
* @param expected - Secret attendu, lu dans la configuration du serveur.
* @returns `true` si et seulement si les deux valeurs sont identiques et la
*   configuration valide.
* @throws {CryptoError} `RANDOM_SOURCE_UNAVAILABLE` si l'environnement ne
*   fournit pas l'API Web Crypto (`crypto.subtle`, qui porte aussi l'al\u00e9a de
*   la cl\u00e9) : aucun repli sur une comparaison non constante.
* @example
* ```ts
* const trusted = await matchesSharedSecret(
*   request.headers.get('x-lueur-reveal-secret'),
*   configuration.callerSecret,
* );
* if (!trusted) return new Response(null, { status: 403 });
* ```
*/
async function matchesSharedSecret(presented, expected) {
	if (!hasAcceptableLength(expected, 32)) return false;
	if (typeof presented !== "string" || !hasAcceptableLength(presented, 1)) return false;
	const subtle = globalThis.crypto?.subtle;
	if (subtle === void 0) throw new CryptoError("RANDOM_SOURCE_UNAVAILABLE", "API Web Crypto indisponible dans cet environnement.");
	const encoder = new TextEncoder();
	const key = await subtle.generateKey(HMAC_PARAMETERS, false, ["sign", "verify"]);
	const expectedMac = await subtle.sign("HMAC", key, encoder.encode(expected));
	return subtle.verify("HMAC", key, expectedMac, encoder.encode(presented));
}

export { matchesSharedSecret };