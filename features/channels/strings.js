// Every merchant-facing and buyer-facing string of this feature, in English,
// French and Spanish. The admin panel receives the whole table through
// `load` and picks a language in the browser. `{names}`, `{count}`, `{title}`,
// `{date}` and `{url}` are filled by fill().
import { more } from "./strings-wholesale.js";

export const languages = ["en", "fr", "es"];

export const strings = {
  en: {
    heading: "Channels, wholesale and bundles",
    intro:
      "Shopify only sells preorder purchase options through the Online Store checkout. Check each product before its offer goes live.",
    check: "Check channels",
    checking: "Checking…",
    checked: "Last checked",
    never: "Not checked yet",
    clear:
      "No channel, wholesale or bundle conflict was detected for this product. Bundle apps that work through discounts or cart functions cannot be detected, so this is not proof that none is involved.",
    acknowledge: "I have read these warnings",
    acknowledged: "Warnings acknowledged",
    failed: "The check could not be completed. Try again.",
    live: "Live offer",
    b2bHeading: "Wholesale (B2B) buyers",
    b2bUnset: "Not decided",
    b2bExcluded: "Excluded: wholesale buyers cannot preorder this product",
    b2bDraft: "Wholesale preorders are taken as draft orders",
    b2bSave: "Save",
    draftHeading: "Create a wholesale preorder draft",
    draftCompany: "Company location",
    draftSearch: "Search companies",
    draftQuantity: "Quantity",
    draftCreate: "Create draft order",
    draftCreated:
      "Draft order {name} created. Review and send it from Shopify.",
    draftPending:
      "Shopify has not confirmed the draft order yet. Do not create it again. This list updates when Shopify confirms.",
    draftRejected: "Shopify rejected the draft order. Nothing was created.",
    draftScope:
      "The app is not allowed to create draft orders or read companies. Ask the store owner to approve the updated permissions.",
    draftContact:
      "This company has no main contact. Add one in Shopify, then try again.",
    draftAbsent: "Shopify never created this draft order. You can try again.",
    draftEarlier:
      "An earlier draft order request for this product was still open, so nothing new was sent. Check its outcome in the list below before creating another.",
    draftsHeading: "Wholesale draft order requests",
    draftUnnamed: "No draft order number",
    draftStates: {
      pending: "Waiting for Shopify to confirm",
      created: "Created",
      rejected: "Rejected by Shopify",
      absent: "Never created",
    },
    draftNote:
      "A draft order cannot carry a Shopify purchase option. The ship date is written on the line as an attribute, and the order will not appear in preorder reports, delay notices or buyer self-cancellation.",
    posHeading: "In store (Shopify POS)",
    posNote:
      "Shopify POS cannot take payment for a preorder purchase option. With the PreStockIt POS extension, staff can email the customer a link to preorder online, or register them for a restock alert.",
    warnings: {
      publications_unknown:
        "The app cannot read this product's sales channels. Ask the store owner to approve the read_publications permission.",
      channel_loss:
        "When this offer goes live, Shopify removes the product from: {names}. A product that can only be bought with a purchase option stays published on the Online Store only.",
      sold_without_terms:
        "This product can be bought right now on {names} without the preorder ship date or terms, because it is no longer limited to its purchase option in Shopify.",
      pos_handoff:
        "This product is on Shopify POS. POS cannot sell a preorder, so it will leave POS while the offer is live. Staff can use the PreStockIt POS extension instead.",
      b2b_undecided:
        "This product is in {count} B2B catalog(s): {names}. Shopify's B2B checkout rejects preorder purchase options, so wholesale buyers will not be able to buy it. Choose how to handle wholesale buyers below.",
      b2b_excluded:
        "Wholesale buyers are excluded from this preorder ({count} B2B catalog(s)).",
      b2b_draft:
        "Wholesale preorders for this product are taken as draft orders ({count} B2B catalog(s)).",
      b2b_unknown:
        "The app could not read this store's B2B catalogs, so it cannot tell whether wholesale buyers can see this product. Shopify's B2B checkout does not accept preorder purchase options. Check the product's B2B catalogs in Shopify before going live.",
      publications_truncated:
        "This product has more sales channels or B2B catalogs than the app reads in one check. Some were not checked, so review them in Shopify before going live.",
      bundle_parent:
        "This product is a bundle. Shopify does not split a bundle sold with this preorder into its components, and removes a bundle variant that requires components from the cart, so customers may be unable to preorder it. Put the preorder on the component products instead.",
      bundle_component:
        "This variant is a component of {count} bundle(s). Those bundles are sold without preorder terms, and may stop being purchasable while this product requires a purchase option.",
      bundle_app:
        "This product looks like it is managed by a bundle app ({names}). This is a name match, not a confirmed link. See the bundle compatibility table before going live.",
    },
    draft: {
      attribute: "Preorder",
      ships: "Ships on or after {date}",
      note: "Wholesale preorder created with PreStockIt. Expected to ship on or after {date}.",
    },
    launchHold: {
      panel:
        "The scheduled start of {title} on {time} was held and nothing was published. Check its channels below, confirm the warnings, then schedule the start again.",
      subject: "Scheduled preorder start held: {title}",
      intro:
        "The scheduled preorder start of {title} on {time} did not run. Nothing was published and no customer can preorder it yet.",
      attention:
        "Right before the start, PreStockIt checked the product's sales channels, wholesale catalogs and bundles again and found a warning you have not confirmed. Something changed in Shopify since you last checked this product.",
      unavailable:
        "Right before the start, PreStockIt could not complete the check of the product's sales channels, wholesale catalogs and bundles in Shopify, so it did not publish the preorder.",
      next: "What to do: open PreStockIt in your Shopify admin, go to “Channels, wholesale and bundles”, press “Check channels” for {title}, read and confirm the warnings, then schedule the start again under “Timed launches”.",
    },
    mail: {
      subject: "Your preorder link for {title}",
      text: "Hello,\n\nYou asked us in store to send you the link to preorder {title}.\n\nExpected to ship on or after: {date}\n\nComplete your preorder here:\n{url}\n\nYou pay online at checkout, and the ship date and cancellation terms are shown before you pay.\n\nIf you did not ask for this email, you can ignore it. We have not added you to any mailing list.",
    },
  },
  fr: {
    heading: "Canaux, vente en gros et lots",
    intro:
      "Shopify ne vend les options d'achat en précommande que par le paiement de la boutique en ligne. Vérifiez chaque produit avant la mise en ligne de son offre.",
    check: "Vérifier les canaux",
    checking: "Vérification…",
    checked: "Dernière vérification",
    never: "Pas encore vérifié",
    clear:
      "Aucun conflit de canal, de vente en gros ou de lot n'a été détecté pour ce produit. Les applications de lots qui passent par des réductions ou des fonctions de panier ne sont pas détectables : ce n'est donc pas la preuve qu'aucune n'intervient.",
    acknowledge: "J'ai lu ces avertissements",
    acknowledged: "Avertissements confirmés",
    failed: "La vérification n'a pas abouti. Réessayez.",
    live: "Offre en ligne",
    b2bHeading: "Acheteurs en gros (B2B)",
    b2bUnset: "Non décidé",
    b2bExcluded:
      "Exclus : les acheteurs en gros ne peuvent pas précommander ce produit",
    b2bDraft: "Les précommandes en gros passent par des commandes provisoires",
    b2bSave: "Enregistrer",
    draftHeading: "Créer une commande provisoire de précommande en gros",
    draftCompany: "Site de l'entreprise",
    draftSearch: "Rechercher des entreprises",
    draftQuantity: "Quantité",
    draftCreate: "Créer la commande provisoire",
    draftCreated:
      "Commande provisoire {name} créée. Vérifiez-la et envoyez-la depuis Shopify.",
    draftPending:
      "Shopify n'a pas encore confirmé la commande provisoire. Ne la créez pas une seconde fois. Cette liste se met à jour quand Shopify confirme.",
    draftRejected:
      "Shopify a refusé la commande provisoire. Rien n'a été créé.",
    draftScope:
      "L'application n'est pas autorisée à créer des commandes provisoires ni à lire les entreprises. Demandez au propriétaire de la boutique d'approuver les nouvelles autorisations.",
    draftContact:
      "Cette entreprise n'a pas de contact principal. Ajoutez-en un dans Shopify, puis réessayez.",
    draftAbsent:
      "Shopify n'a jamais créé cette commande provisoire. Vous pouvez réessayer.",
    draftEarlier:
      "Une demande de commande provisoire antérieure pour ce produit était encore ouverte : rien de nouveau n'a été envoyé. Vérifiez son résultat dans la liste ci-dessous avant d'en créer une autre.",
    draftsHeading: "Demandes de commandes provisoires en gros",
    draftUnnamed: "Pas de numéro de commande provisoire",
    draftStates: {
      pending: "En attente de confirmation par Shopify",
      created: "Créée",
      rejected: "Refusée par Shopify",
      absent: "Jamais créée",
    },
    draftNote:
      "Une commande provisoire ne peut pas porter une option d'achat Shopify. La date d'expédition est inscrite sur la ligne comme attribut, et la commande n'apparaîtra pas dans les rapports de précommande, les avis de retard ni l'annulation par l'acheteur.",
    posHeading: "En magasin (Shopify POS)",
    posNote:
      "Shopify POS ne peut pas encaisser une option d'achat en précommande. Avec l'extension POS de PreStockIt, le personnel peut envoyer au client un lien pour précommander en ligne, ou l'inscrire à une alerte de retour en stock.",
    warnings: {
      publications_unknown:
        "L'application ne peut pas lire les canaux de vente de ce produit. Demandez au propriétaire de la boutique d'approuver l'autorisation read_publications.",
      channel_loss:
        "À la mise en ligne de cette offre, Shopify retire le produit de : {names}. Un produit achetable uniquement avec une option d'achat reste publié sur la boutique en ligne seulement.",
      sold_without_terms:
        "Ce produit peut être acheté dès maintenant sur {names} sans la date d'expédition ni les conditions de précommande, car il n'est plus limité à son option d'achat dans Shopify.",
      pos_handoff:
        "Ce produit est sur Shopify POS. POS ne peut pas vendre une précommande : il quittera POS tant que l'offre est en ligne. Le personnel peut utiliser l'extension POS de PreStockIt à la place.",
      b2b_undecided:
        "Ce produit figure dans {count} catalogue(s) B2B : {names}. Le paiement B2B de Shopify refuse les options d'achat en précommande : les acheteurs en gros ne pourront pas l'acheter. Choisissez ci-dessous comment traiter les acheteurs en gros.",
      b2b_excluded:
        "Les acheteurs en gros sont exclus de cette précommande ({count} catalogue(s) B2B).",
      b2b_draft:
        "Les précommandes en gros de ce produit passent par des commandes provisoires ({count} catalogue(s) B2B).",
      b2b_unknown:
        "L'application n'a pas pu lire les catalogues B2B de cette boutique : elle ne peut pas dire si les acheteurs en gros voient ce produit. Le paiement B2B de Shopify n'accepte pas les options d'achat en précommande. Vérifiez les catalogues B2B du produit dans Shopify avant la mise en ligne.",
      publications_truncated:
        "Ce produit a plus de canaux de vente ou de catalogues B2B que l'application n'en lit en une vérification. Certains n'ont pas été vérifiés : contrôlez-les dans Shopify avant la mise en ligne.",
      bundle_parent:
        "Ce produit est un lot. Shopify ne décompose pas un lot vendu avec cette précommande et retire du panier une variante de lot qui exige des composants : les clients risquent de ne pas pouvoir le précommander. Placez plutôt la précommande sur les produits composants.",
      bundle_component:
        "Cette variante est un composant de {count} lot(s). Ces lots sont vendus sans conditions de précommande et peuvent ne plus être achetables tant que ce produit exige une option d'achat.",
      bundle_app:
        "Ce produit semble géré par une application de lots ({names}). C'est une correspondance de nom, pas un lien confirmé. Consultez le tableau de compatibilité des lots avant la mise en ligne.",
    },
    draft: {
      attribute: "Précommande",
      ships: "Expédition à partir du {date}",
      note: "Précommande en gros créée avec PreStockIt. Expédition prévue à partir du {date}.",
    },
    launchHold: {
      panel:
        "Le lancement programmé de {title} le {time} a été suspendu et rien n'a été publié. Vérifiez ses canaux ci-dessous, confirmez les avertissements, puis programmez à nouveau le lancement.",
      subject: "Lancement de précommande programmé suspendu : {title}",
      intro:
        "Le lancement programmé de la précommande de {title} le {time} n'a pas eu lieu. Rien n'a été publié et aucun client ne peut encore le précommander.",
      attention:
        "Juste avant le lancement, PreStockIt a de nouveau vérifié les canaux de vente, les catalogues de gros et les lots du produit et a trouvé un avertissement que vous n'avez pas confirmé. Quelque chose a changé dans Shopify depuis votre dernière vérification de ce produit.",
      unavailable:
        "Juste avant le lancement, PreStockIt n'a pas pu terminer la vérification des canaux de vente, des catalogues de gros et des lots du produit dans Shopify, et n'a donc pas publié la précommande.",
      next: "Que faire : ouvrez PreStockIt dans votre interface administrateur Shopify, allez dans « Canaux, vente en gros et lots », cliquez sur « Vérifier les canaux » pour {title}, lisez et confirmez les avertissements, puis programmez à nouveau le lancement dans « Timed launches ».",
    },
    mail: {
      subject: "Votre lien de précommande pour {title}",
      text: "Bonjour,\n\nVous nous avez demandé en magasin de vous envoyer le lien pour précommander {title}.\n\nExpédition prévue à partir du : {date}\n\nFinalisez votre précommande ici :\n{url}\n\nVous payez en ligne au moment de la commande ; la date d'expédition et les conditions d'annulation sont affichées avant le paiement.\n\nSi vous n'avez pas demandé cet e-mail, vous pouvez l'ignorer. Nous ne vous avons ajouté à aucune liste de diffusion.",
    },
  },
  es: {
    heading: "Canales, venta mayorista y packs",
    intro:
      "Shopify solo vende opciones de compra en preventa a través del pago de la tienda online. Revisa cada producto antes de publicar su oferta.",
    check: "Revisar canales",
    checking: "Revisando…",
    checked: "Última revisión",
    never: "Aún sin revisar",
    clear:
      "No se detectó ningún conflicto de canal, venta mayorista o pack para este producto. Las aplicaciones de packs que funcionan con descuentos o funciones de carrito no se pueden detectar, así que esto no prueba que no intervenga ninguna.",
    acknowledge: "He leído estas advertencias",
    acknowledged: "Advertencias confirmadas",
    failed: "No se pudo completar la revisión. Inténtalo de nuevo.",
    live: "Oferta publicada",
    b2bHeading: "Compradores mayoristas (B2B)",
    b2bUnset: "Sin decidir",
    b2bExcluded:
      "Excluidos: los compradores mayoristas no pueden reservar este producto",
    b2bDraft: "Las preventas mayoristas se toman como pedidos preliminares",
    b2bSave: "Guardar",
    draftHeading: "Crear un pedido preliminar de preventa mayorista",
    draftCompany: "Sucursal de la empresa",
    draftSearch: "Buscar empresas",
    draftQuantity: "Cantidad",
    draftCreate: "Crear pedido preliminar",
    draftCreated:
      "Pedido preliminar {name} creado. Revísalo y envíalo desde Shopify.",
    draftPending:
      "Shopify aún no ha confirmado el pedido preliminar. No lo crees otra vez. Esta lista se actualiza cuando Shopify confirma.",
    draftRejected: "Shopify rechazó el pedido preliminar. No se creó nada.",
    draftScope:
      "La aplicación no tiene permiso para crear pedidos preliminares ni leer empresas. Pide al propietario de la tienda que apruebe los nuevos permisos.",
    draftContact:
      "Esta empresa no tiene contacto principal. Añade uno en Shopify e inténtalo de nuevo.",
    draftAbsent:
      "Shopify nunca creó este pedido preliminar. Puedes intentarlo de nuevo.",
    draftEarlier:
      "Una solicitud anterior de pedido preliminar para este producto seguía abierta, así que no se envió nada nuevo. Comprueba su resultado en la lista de abajo antes de crear otra.",
    draftsHeading: "Solicitudes de pedidos preliminares mayoristas",
    draftUnnamed: "Sin número de pedido preliminar",
    draftStates: {
      pending: "A la espera de la confirmación de Shopify",
      created: "Creado",
      rejected: "Rechazado por Shopify",
      absent: "Nunca creado",
    },
    draftNote:
      "Un pedido preliminar no puede llevar una opción de compra de Shopify. La fecha de envío se escribe en la línea como atributo, y el pedido no aparecerá en los informes de preventa, los avisos de retraso ni la cancelación por el comprador.",
    posHeading: "En tienda (Shopify POS)",
    posNote:
      "Shopify POS no puede cobrar una opción de compra en preventa. Con la extensión POS de PreStockIt, el personal puede enviar al cliente un enlace para reservar online o registrarlo para un aviso de reposición.",
    warnings: {
      publications_unknown:
        "La aplicación no puede leer los canales de venta de este producto. Pide al propietario de la tienda que apruebe el permiso read_publications.",
      channel_loss:
        "Cuando esta oferta se publique, Shopify retirará el producto de: {names}. Un producto que solo se puede comprar con una opción de compra queda publicado únicamente en la tienda online.",
      sold_without_terms:
        "Este producto se puede comprar ahora mismo en {names} sin la fecha de envío ni las condiciones de preventa, porque ya no está limitado a su opción de compra en Shopify.",
      pos_handoff:
        "Este producto está en Shopify POS. POS no puede vender una preventa, así que saldrá de POS mientras la oferta esté publicada. El personal puede usar la extensión POS de PreStockIt.",
      b2b_undecided:
        "Este producto está en {count} catálogo(s) B2B: {names}. El pago B2B de Shopify rechaza las opciones de compra en preventa, así que los compradores mayoristas no podrán comprarlo. Elige abajo cómo tratar a los compradores mayoristas.",
      b2b_excluded:
        "Los compradores mayoristas están excluidos de esta preventa ({count} catálogo(s) B2B).",
      b2b_draft:
        "Las preventas mayoristas de este producto se toman como pedidos preliminares ({count} catálogo(s) B2B).",
      b2b_unknown:
        "La aplicación no pudo leer los catálogos B2B de esta tienda, así que no puede saber si los compradores mayoristas ven este producto. El pago B2B de Shopify no acepta opciones de compra en preventa. Revisa los catálogos B2B del producto en Shopify antes de publicar.",
      publications_truncated:
        "Este producto tiene más canales de venta o catálogos B2B de los que la aplicación lee en una revisión. Algunos no se revisaron: compruébalos en Shopify antes de publicar.",
      bundle_parent:
        "Este producto es un pack. Shopify no divide en sus componentes un pack vendido con esta preventa y retira del carrito una variante de pack que exige componentes, así que los clientes pueden no poder reservarlo. Pon la preventa en los productos componentes.",
      bundle_component:
        "Esta variante es un componente de {count} pack(s). Esos packs se venden sin condiciones de preventa y pueden dejar de poder comprarse mientras este producto exija una opción de compra.",
      bundle_app:
        "Este producto parece gestionado por una aplicación de packs ({names}). Es una coincidencia de nombre, no un vínculo confirmado. Consulta la tabla de compatibilidad de packs antes de publicar.",
    },
    draft: {
      attribute: "Preventa",
      ships: "Envío a partir del {date}",
      note: "Preventa mayorista creada con PreStockIt. Envío previsto a partir del {date}.",
    },
    launchHold: {
      panel:
        "El inicio programado de {title} el {time} se ha retenido y no se ha publicado nada. Revisa sus canales abajo, confirma las advertencias y vuelve a programar el inicio.",
      subject: "Inicio de preventa programado retenido: {title}",
      intro:
        "El inicio programado de la preventa de {title} el {time} no se ha ejecutado. No se ha publicado nada y ningún cliente puede reservarlo todavía.",
      attention:
        "Justo antes del inicio, PreStockIt volvió a revisar los canales de venta, los catálogos mayoristas y los packs del producto y encontró una advertencia que no has confirmado. Algo ha cambiado en Shopify desde la última vez que revisaste este producto.",
      unavailable:
        "Justo antes del inicio, PreStockIt no pudo completar la revisión de los canales de venta, los catálogos mayoristas y los packs del producto en Shopify, por lo que no publicó la preventa.",
      next: "Qué hacer: abre PreStockIt en tu panel de control de Shopify, ve a «Canales, venta mayorista y packs», pulsa «Revisar canales» para {title}, lee y confirma las advertencias y vuelve a programar el inicio en «Timed launches».",
    },
    mail: {
      subject: "Tu enlace de preventa para {title}",
      text: "Hola:\n\nNos pediste en la tienda que te enviáramos el enlace para reservar {title}.\n\nEnvío previsto a partir del: {date}\n\nCompleta tu preventa aquí:\n{url}\n\nPagas online al finalizar la compra, y la fecha de envío y las condiciones de cancelación se muestran antes de pagar.\n\nSi no pediste este correo, puedes ignorarlo. No te hemos añadido a ninguna lista de correo.",
    },
  },
};

// Tracked wholesale preorders and the POS hand-off link.
for (const code of languages) Object.assign(strings[code], more[code]);

export function fill(template, values = {}) {
  return template.replace(/\{(\w+)\}/g, (_, key) =>
    values[key] === undefined ? "" : String(values[key]),
  );
}
export function language(value) {
  const code =
    typeof value === "string" ? value.toLowerCase().split(/[-_]/)[0] : "";
  return languages.includes(code) ? code : "en";
}
