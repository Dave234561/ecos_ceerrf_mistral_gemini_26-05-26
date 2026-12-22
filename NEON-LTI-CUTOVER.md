# ECOS CEERRF – migration PostgreSQL vers Neon (recette privée)

## Architecture et périmètre

Le projet ECOS CEERRF/LTI utilise aujourd'hui la base Supabase
`wpyoflavoquuzswqicwk`. Les URLs publiques Supabase du projet Vercel
`ecos-ceerrf-mistral-gemini-26-05-26` sont configurées pour tous les
environnements. **La version principale et la version LTI doivent donc être
validées séparément avant retrait de la source.**

Cette branche est issue de `feature/lti`, pas de `main`. Ne pas fusionner la
fonctionnalité LTI dans main à l'occasion de la migration.

- `DATABASE_PROVIDER=supabase` (par défaut) conserve exactement le chemin REST
  actuel. `DATABASE_PROVIDER=neon` active uniquement le serveur PostgreSQL.
- `NEON_DATABASE_URL` est une variable secrète serveur, jamais préfixée VITE_,
  avec un hôte Neon, TLS vérifié, pool limité. Ne jamais enregistrer sa valeur.
- Auth Firebase, validation OIDC/LTI, contrôle de rejeu et contrôle des rôles
  restent côté serveur. Les mises à jour du tableau enseignant restent sur
  l'API authentifiée. Ne pas activer de Realtime public sur la base.
- La table de liaison historique `training_session_scenarios` n'existe pas dans
  la source vérifiée : la branche Neon enregistre les sélections dans
  `training_sessions.scenario_ids`, seule représentation effectivement migrée.
- La base cible garde 12 tables avec RLS, 43 contraintes, 61 index, 8 politiques,
  11 séquences et aucune permission publique. Les 1 295 lignes des 12 tables
  étaient identiques à la copie initiale, mais ce n'est pas une réplication continue.

## Recette

```sh
node --import tsx --test server/database/neon-query-client.test.ts server/database/neon-lti-contract.test.ts
npm run build
```

La commande ci-dessous est volontairement bloquée sauf dans la base de test
`lti_adapter_qa` (données exclusivement synthétiques). Injecter le secret dans
le processus via le gestionnaire de secrets, sans le mettre dans la commande.

```sh
DATABASE_PROVIDER=neon LTI_NEON_QA=1 node --import tsx --test server/database/neon-query-client.integration.test.ts
```

- Vérification par connecteur Neon : 14 requêtes SQL générées par l'adaptateur
  réussies dans la base de test isolée, liens de sessions/enseignants corrects,
  filtre sur un autre étudiant = 0, upsert conservant l'identifiant ; nouvelle
  insertion du nonce rejetée avec SQLSTATE 23505.
- Le test de connexion du runtime local a rencontré EAI_AGAIN (DNS).
  Cela **ne valide pas** la connexion réseau de Vercel. Le test réel avec le
  connecteur PostgreSQL reste requis sur un déploiement privé.
- Le dépôt comporte déjà des diagnostics TypeScript indépendants de ce lot.
  La compilation Vite/esbuild doit réussir sur le commit livré.

## Mise en ligne contrôlée

1. Vérifier le SHA déployé, les variables branchées et les URL publiques de
   l'environnement étudiant et du chemin LTI. Ne pas copier de secrets dans
   une sortie de journal. Vérifier l'absence de consommateurs supplémentaires.
2. Préparer sur `main` le même adaptateur sans fusionner LTI. Ne jamais
   promouvoir un aperçu contenant des données synthétiques en production.
3. Déployer une préversion privée pour chaque chemin, avec le secret QA et le
   flag Neon uniquement sur ces préversions. Maintenir les variables Firebase
   et LTI dédiées au test ; utiliser un LMS de recette et des identités fictives.
4. Recette réelle : accueil/scénarios, login, contrôle d'accès étudiant/enseignant,
   lancement LTI avec signature correcte puis rejet du rejeu, cas patient, échanges
   et évaluation réellement persistés après reconnexion, tableau enseignant,
   vérification d'isolation entre deux étudiants, création/enrôlement de session.
   Corriger toute exception avant la suite.
5. Suspendre brièvement les nouvelles écritures sur la source pendant la
   synchronisation finale. Recalculer les empreintes des 12 tables et les positions
   des séquences dans les deux bases. La copie de décembre n'est pas suffisante
   si l'activité a changé depuis. Vérifier les contraintes et la confidentialité.
6. Basculer les deux déploiements sur Neon, contrôler immédiatement les parcours
   et l'absence de requêtes restantes vers Supabase. Garder la source et le
   déploiement précédent pendant l'observation. Si échec avant nouvelles écritures,
   retour au flag Supabase. Après nouvelles écritures Neon, une resynchronisation
   de retour est indispensable avant de rebasculer, pour ne pas perdre de données.
7. Le retrait Supabase est une opération distincte, uniquement après preuve de
   bon fonctionnement en conditions réelles et sauvegarde restaurable.
