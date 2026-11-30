/**
 * Imports `?raw` de Vite (contenu texte d'un fichier), utilisés par les tests
 * seulement : le paquet n'a pas les types de Node (code exécuté par Deno).
 */
declare module '*?raw' {
  const content: string;
  export default content;
}
