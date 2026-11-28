/**
 * Vecteurs d'interopérabilité de @lueur/crypto — FICHIER GÉNÉRÉ, NE PAS MODIFIER.
 *
 * Produits par libsodium-wrappers-sumo (web) via generate-interop-vectors.test.ts,
 * à partir des entrées fixes de interop-inputs.ts. Toute plateforme doit les
 * ouvrir et les vérifier à l'identique (suite de conformité).
 * Régénérer uniquement pour une nouvelle version de format (ADR 0007).
 */
export const INTEROP_VECTORS = {
  senderBoxPublicKey: '1b1b58dd50ea14b60da17b790cd02754d970c9bab864ebb3c0f3016fe51d3f57',
  senderSignPublicKey: '8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c',
  recipientBoxPublicKey: '60346e7c911a5f6ba154129174cafe75b294ac3bbd5549632f48cec6266f8410',
  recipientSignPublicKey: '8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394',
  recipientFingerprint: '93128 08317 32394 94555 29231 60374',
  photoHash: '44ced614af6a082bb659bfa36aed9d05ac059f0d90600fb8e86979532516c58d',
  thumbnailHash: '74ceea07969fcb87a3409b071f70f36423aa88fd10515b6b084ab629093fe01f',
  photoEnvelope:
    '01ef1e54573aae685190e5ae0d45683eb6b0308e6e29f8bb48e28814c42d426e21aa80d89be1b886c1c4e869916c6d008294e08483be0c2da0f356e8b29d93f6bfe28dabb5b4b517164e5de67c04',
  thumbnailEnvelope:
    '013c122da3dc1de8de3fce4ce459fc7914328cedc1771fe8050a79a71b0524df68c5f5af655b8ec7edce836c5e7feb89fb94eb025ba771acfd644d56e14ade85',
  wrappedKey:
    'd2c6d0f7d10a01c6b1f41c18d84357c86602f02797b34cbc70361ad56103794c3e2cde62bc0d8cdd2bef89a5f430bac9d8587d36fa06c9f88fabbaeacabde581b0afa3f37d8d2cda6740c42411bf8a2e',
  grantSignature:
    'b53b5963325db7a4145d6ff44610c5d2b67ff5a49fc11847670718168d5552da6760b023e66a41c0802d99d7d961a4baafdc29ce5888be73ca077a17f9780000',
  keyBackupEnvelope:
    '0197d94ff9806c4366c11070cf33628e37e5122377c7fa3a254cd9bd8c12242316f0140486ccc5f3fa18bc66173130f3c4c1808416e990878873db2ffe81aa1b963dc02f7d443fa5a03d7db5e3c6497bf0b19eeba992db2c230e681b78bb12217fe9fc1a2846fd3ada2809f7271801831dd693825df75f29ea7c48e4caefda780f1a86ce549b5d4c3a0fe79e3295b2485d2f74c2553edc813014e8df6e6f706aaabdc598fb279dfd77',
  backupSaltHex: '27a0b00be1c894e34f90b37bebf30d3c',
  keyBackupOpsLimit: 3,
  keyBackupMemLimitBytes: 67108864,
  argon2idOutput: '497396612d9c0301c9cabece6757778873a767ad9228be8c8dad49489df0dc66',
} as const;
