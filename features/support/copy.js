// Merchant-facing words for the support panel, in English, French and
// Spanish. copy.test.mjs checks that the three languages carry the same keys.
const en = {
  heading: "Help and repair",
  intro:
    "PreStockIt checks your setup and shows how to fix what it finds. Most problems take a minute and need no message to anyone.",
  allGood: "No problems found in the checks PreStockIt can run from here.",
  checkAgain: "Check again",
  checking: "Checking…",
  checkFailed: "The check could not finish. Try again in a moment.",
  fixed: "Fixed: ",
  fixRunning: "Working…",
  fixDone: "Done. Checking again…",
  fixFailed: "That did not work. Follow the steps, then choose Check again.",
  fix: {
    theme_editor: "Open the theme editor",
    check_placement: "Check the product page now",
    sync: "Sync products now",
    billing: "Open the plan page",
    mail_log: "Show delivery log",
    ticket: "Ask support",
  },
  problems: {
    block_missing: {
      title: "The preorder button is missing from a product page",
      why: "The Preorder block is not on the product template that this product uses, so buyers see nothing.",
      steps: [
        "Open the theme editor with the button below. It opens the product template with the Preorder block ready to add.",
        "Place the block inside Product information, next to the buy buttons, and choose Save.",
        "Come back here and choose Check again.",
      ],
    },
    proxy_path: {
      title: "The block cannot reach PreStockIt (wrong app proxy path)",
      why: "The block is on the page but its App proxy path setting does not match the path Shopify uses for this app.",
      steps: [
        "Open the theme editor and select the Preorder block.",
        "Set App proxy path to {path}. Leave out the domain and any trailing slash.",
        "Use the same path in Collection badges, Featured preorder badge and Cart review if you use them, then Save.",
        "Come back here and choose Check again.",
      ],
    },
    block_hidden: {
      title: "The preorder block is on the page but hidden",
      why: "The block sits in a part of the template that buyers cannot see.",
      steps: [
        "Open the theme editor and find the Preorder block in the product template.",
        "Drag it into the visible Product information section and Save.",
        "Come back here and choose Check again.",
      ],
    },
    block_duplicate: {
      title: "The preorder block appears more than once",
      why: "Two Preorder blocks on one template show two buttons and confuse buyers.",
      steps: [
        "Open the theme editor and look for every Preorder block on the product template.",
        "Remove all but one and Save.",
        "Come back here and choose Check again.",
      ],
    },
    block_wrong_target: {
      title: "A product moved to a different template",
      why: "The last check ran against a template this product no longer uses.",
      steps: [
        "Sync products with the button below so PreStockIt reads the current template.",
        "Open the product in PreStockIt and choose Check placement.",
      ],
    },
    block_unchecked: {
      title: "A preorder product page has not been checked yet",
      why: "PreStockIt has not yet seen the button on the live page for this product.",
      steps: [
        "Choose the button below to check the live product page.",
        "If the check reports a problem, it will appear here with its fix.",
      ],
    },
    catalog_sync: {
      title: "Products are not synced",
      why: "PreStockIt could not finish reading your products, so stock and offers may be out of date.",
      steps: [
        "Sync products with the button below.",
        "If it fails again, wait a minute and try once more. Then ask support.",
      ],
    },
    offer_repair: {
      title: "A preorder change did not finish",
      why: "A change to an offer was sent to Shopify and PreStockIt is still confirming it.",
      steps: [
        "Sync products with the button below. PreStockIt reads Shopify and completes or clears the change. It never sends the change twice.",
        "Open the affected product if it still shows Needs review.",
      ],
    },
    inventory_overdue: {
      title: "Stock updates are waiting",
      why: "An inventory change from Shopify has waited more than five minutes, so alerts may be late.",
      steps: [
        "Sync products with the button below to process it now.",
        "Come back here and choose Check again.",
      ],
    },
    alerts_failing: {
      title: "Some stock alerts could not be delivered",
      why: "The email provider refused some alert emails after several tries.",
      steps: [
        "Open the delivery log with the button below to see which alerts failed.",
        "Retry from the log. An alert that was accepted is never sent twice.",
        "If every alert fails, ask support: the sending domain may need attention.",
      ],
    },
    alerts_some_failed: {
      title: "A few stock alerts could not be delivered",
      why: "Nothing is broken: alerts sent after these went out normally. The email provider refused these particular addresses.",
      steps: [
        "Open the delivery log with the button below to see which alerts failed.",
        "No action is needed unless you want to retry one from the log.",
      ],
    },
    alerts_no_sender: {
      title: "Alerts are waiting but email sending is off",
      why: "Buyers have signed up, but this installation has no working email sender. You cannot change this from the store.",
      steps: [
        "Ask support with the button below. Your diagnostics are attached automatically.",
      ],
    },
    alerts_waiting: {
      title: "Alerts are waiting for stock",
      why: "Nothing is broken. Alerts go out when Shopify reports that the item can be bought online again.",
      steps: [
        "Add stock in Shopify at a location that fulfils online orders.",
        "Make sure the product is active and published to the Online Store.",
      ],
    },
    plan_blocked: {
      title: "The plan could not be confirmed",
      why: "PreStockIt could not confirm an active plan, so new preorders are paused. Your plan is never changed automatically.",
      steps: [
        "Open the plan page with the button below and confirm the plan.",
        "Reopen PreStockIt.",
      ],
    },
  },
  getHelp: "Get help from a person",
  ownerOnly:
    "Only the store owner can send a support request, because it includes the store's configuration.",
  topic: "What is it about?",
  topics: {
    setup: "Setting up",
    storefront: "Button or theme",
    alerts: "Stock alerts",
    orders: "Preorder orders",
    billing: "Plan and billing",
    other: "Something else",
  },
  contact: "Email address for our reply",
  message: "What happened?",
  messageHint:
    "Describe the problem. Do not include buyer names, email addresses or order numbers.",
  language: "Reply language",
  review: "Review what will be sent",
  previewTitle: "This is exactly what will be sent to {address}",
  previewNote:
    "It contains your message, status codes and your saved configuration. It contains no buyer data.",
  consent: "I have read this and agree to send it to PreStockIt support.",
  send: "Send to support",
  sending: "Sending…",
  sent: "Sent. Your request number is {ticket}. We reply by email.",
  pending:
    "Saved as {ticket}. Delivery is being confirmed and will be retried automatically. You do not need to send it again.",
  reasons: {
    limit:
      "You have sent several requests today. Reply to our email instead, or write to {address}.",
    unavailable: "Support email is not set up here. Write to {address}.",
    blocked: "This test installation cannot send email. Write to {address}.",
    failed: "The request could not be sent. Write to {address}.",
    changed:
      "Your diagnostics changed while you were reading. Review the updated text below and send again.",
    personal_data:
      "Your message contains an email address, a phone number or an order number. Remove buyer details and try again.",
    secret:
      "Your message looks like it contains a password, an access token or an API key. Remove it and try again. Support never needs one.",
    invalid: "Check the email address and message, then try again.",
  },
  fallbackAddress: "the support address on the app listing",
  recent: "Recent requests",
  states: {
    sent: "sent",
    pending: "confirming delivery",
    failed: "not sent",
    unconfirmed: "delivery not confirmed",
  },
  chat: "Chat with support",
  chatNote:
    "Opens a chat window from our support provider. Nothing about your store is shared until you write.",
  chatFailed: "Chat is not available right now. Use the form above.",
};

const fr = {
  heading: "Aide et réparation",
  intro:
    "PreStockIt vérifie votre configuration et explique comment corriger ce qu’il trouve. La plupart des problèmes se règlent en une minute, sans écrire à personne.",
  allGood:
    "Aucun problème trouvé dans les vérifications que PreStockIt peut faire d’ici.",
  checkAgain: "Vérifier à nouveau",
  checking: "Vérification…",
  checkFailed: "La vérification n’a pas abouti. Réessayez dans un instant.",
  fixed: "Corrigé : ",
  fixRunning: "En cours…",
  fixDone: "Terminé. Nouvelle vérification…",
  fixFailed:
    "Cela n’a pas fonctionné. Suivez les étapes, puis choisissez Vérifier à nouveau.",
  fix: {
    theme_editor: "Ouvrir l’éditeur de thème",
    check_placement: "Vérifier la page produit maintenant",
    sync: "Synchroniser les produits",
    billing: "Ouvrir la page du forfait",
    mail_log: "Afficher le journal d’envoi",
    ticket: "Demander de l’aide",
  },
  problems: {
    block_missing: {
      title: "Le bouton de précommande est absent d’une page produit",
      why: "Le bloc Précommande ne figure pas sur le modèle de produit utilisé, les acheteurs ne voient donc rien.",
      steps: [
        "Ouvrez l’éditeur de thème avec le bouton ci-dessous. Il s’ouvre sur le modèle de produit, prêt à ajouter le bloc Précommande.",
        "Placez le bloc dans Informations produit, près des boutons d’achat, puis enregistrez.",
        "Revenez ici et choisissez Vérifier à nouveau.",
      ],
    },
    proxy_path: {
      title:
        "Le bloc ne peut pas joindre PreStockIt (chemin du proxy d’application incorrect)",
      why: "Le bloc est sur la page, mais son réglage Chemin du proxy d’application ne correspond pas au chemin utilisé par Shopify pour cette application.",
      steps: [
        "Ouvrez l’éditeur de thème et sélectionnez le bloc Précommande.",
        "Réglez le chemin du proxy d’application sur {path}. N’ajoutez ni domaine ni barre oblique finale.",
        "Utilisez le même chemin dans Badges de collection, Badge de précommande en vedette et Vérification du panier si vous les utilisez, puis enregistrez.",
        "Revenez ici et choisissez Vérifier à nouveau.",
      ],
    },
    block_hidden: {
      title: "Le bloc de précommande est sur la page mais masqué",
      why: "Le bloc se trouve dans une partie du modèle que les acheteurs ne voient pas.",
      steps: [
        "Ouvrez l’éditeur de thème et repérez le bloc Précommande dans le modèle de produit.",
        "Faites-le glisser dans la section visible Informations produit, puis enregistrez.",
        "Revenez ici et choisissez Vérifier à nouveau.",
      ],
    },
    block_duplicate: {
      title: "Le bloc de précommande apparaît plusieurs fois",
      why: "Deux blocs Précommande sur un même modèle affichent deux boutons et déroutent les acheteurs.",
      steps: [
        "Ouvrez l’éditeur de thème et cherchez tous les blocs Précommande du modèle de produit.",
        "N’en gardez qu’un, puis enregistrez.",
        "Revenez ici et choisissez Vérifier à nouveau.",
      ],
    },
    block_wrong_target: {
      title: "Un produit utilise désormais un autre modèle",
      why: "La dernière vérification portait sur un modèle que ce produit n’utilise plus.",
      steps: [
        "Synchronisez les produits avec le bouton ci-dessous pour que PreStockIt lise le modèle actuel.",
        "Ouvrez le produit dans PreStockIt et choisissez Vérifier l’emplacement.",
      ],
    },
    block_unchecked: {
      title: "Une page de produit en précommande n’a pas encore été vérifiée",
      why: "PreStockIt n’a pas encore vu le bouton sur la page en ligne de ce produit.",
      steps: [
        "Choisissez le bouton ci-dessous pour vérifier la page produit en ligne.",
        "Si la vérification signale un problème, il apparaîtra ici avec sa solution.",
      ],
    },
    catalog_sync: {
      title: "Les produits ne sont pas synchronisés",
      why: "PreStockIt n’a pas pu finir de lire vos produits. Les stocks et les offres peuvent être périmés.",
      steps: [
        "Synchronisez les produits avec le bouton ci-dessous.",
        "En cas de nouvel échec, attendez une minute et réessayez une fois. Demandez ensuite de l’aide.",
      ],
    },
    offer_repair: {
      title: "Une modification de précommande n’est pas terminée",
      why: "Une modification d’offre a été envoyée à Shopify et PreStockIt en attend encore la confirmation.",
      steps: [
        "Synchronisez les produits avec le bouton ci-dessous. PreStockIt lit Shopify, puis termine ou annule la modification. Elle n’est jamais envoyée deux fois.",
        "Ouvrez le produit concerné s’il indique encore À vérifier.",
      ],
    },
    inventory_overdue: {
      title: "Des mises à jour de stock sont en attente",
      why: "Un changement de stock venant de Shopify attend depuis plus de cinq minutes. Les alertes peuvent être en retard.",
      steps: [
        "Synchronisez les produits avec le bouton ci-dessous pour le traiter maintenant.",
        "Revenez ici et choisissez Vérifier à nouveau.",
      ],
    },
    alerts_failing: {
      title: "Certaines alertes de stock n’ont pas pu être remises",
      why: "Le service d’envoi a refusé certains e-mails d’alerte après plusieurs tentatives.",
      steps: [
        "Ouvrez le journal d’envoi avec le bouton ci-dessous pour voir les alertes en échec.",
        "Relancez depuis le journal. Une alerte déjà acceptée n’est jamais envoyée deux fois.",
        "Si toutes les alertes échouent, demandez de l’aide : le domaine d’envoi doit peut-être être vérifié.",
      ],
    },
    alerts_some_failed: {
      title: "Quelques alertes de stock n’ont pas pu être remises",
      why: "Rien n’est cassé : les alertes envoyées ensuite sont parties normalement. Le service d’envoi a refusé ces adresses en particulier.",
      steps: [
        "Ouvrez le journal d’envoi avec le bouton ci-dessous pour voir les alertes en échec.",
        "Aucune action n’est nécessaire, sauf si vous souhaitez en relancer une depuis le journal.",
      ],
    },
    alerts_no_sender: {
      title: "Des alertes attendent mais l’envoi d’e-mails est désactivé",
      why: "Des acheteurs se sont inscrits, mais cette installation n’a pas d’expéditeur fonctionnel. Vous ne pouvez pas le modifier depuis la boutique.",
      steps: [
        "Demandez de l’aide avec le bouton ci-dessous. Vos diagnostics sont joints automatiquement.",
      ],
    },
    alerts_waiting: {
      title: "Des alertes attendent le retour en stock",
      why: "Rien n’est cassé. Les alertes partent lorsque Shopify indique que l’article peut de nouveau être acheté en ligne.",
      steps: [
        "Ajoutez du stock dans Shopify, dans un emplacement qui traite les commandes en ligne.",
        "Vérifiez que le produit est actif et publié sur la boutique en ligne.",
      ],
    },
    plan_blocked: {
      title: "Le forfait n’a pas pu être confirmé",
      why: "PreStockIt n’a pas pu confirmer un forfait actif. Les nouvelles précommandes sont en pause. Votre forfait n’est jamais modifié automatiquement.",
      steps: [
        "Ouvrez la page du forfait avec le bouton ci-dessous et confirmez le forfait.",
        "Rouvrez PreStockIt.",
      ],
    },
  },
  getHelp: "Obtenir l’aide d’une personne",
  ownerOnly:
    "Seul le propriétaire de la boutique peut envoyer une demande d’aide, car elle contient la configuration de la boutique.",
  topic: "De quoi s’agit-il ?",
  topics: {
    setup: "Mise en place",
    storefront: "Bouton ou thème",
    alerts: "Alertes de stock",
    orders: "Commandes en précommande",
    billing: "Forfait et facturation",
    other: "Autre chose",
  },
  contact: "Adresse e-mail pour notre réponse",
  message: "Que s’est-il passé ?",
  messageHint:
    "Décrivez le problème. N’indiquez ni nom d’acheteur, ni adresse e-mail, ni numéro de commande.",
  language: "Langue de la réponse",
  review: "Vérifier ce qui sera envoyé",
  previewTitle: "Voici exactement ce qui sera envoyé à {address}",
  previewNote:
    "Le texte contient votre message, des codes d’état et votre configuration enregistrée. Il ne contient aucune donnée d’acheteur.",
  consent:
    "J’ai lu ce texte et j’accepte de l’envoyer à l’assistance PreStockIt.",
  send: "Envoyer à l’assistance",
  sending: "Envoi…",
  sent: "Envoyé. Votre numéro de demande est {ticket}. Nous répondons par e-mail.",
  pending:
    "Enregistré sous {ticket}. La remise est en cours de confirmation et sera relancée automatiquement. Inutile de l’envoyer à nouveau.",
  reasons: {
    limit:
      "Vous avez envoyé plusieurs demandes aujourd’hui. Répondez plutôt à notre e-mail, ou écrivez à {address}.",
    unavailable:
      "L’e-mail d’assistance n’est pas configuré ici. Écrivez à {address}.",
    blocked:
      "Cette installation de test ne peut pas envoyer d’e-mail. Écrivez à {address}.",
    failed: "La demande n’a pas pu être envoyée. Écrivez à {address}.",
    changed:
      "Vos diagnostics ont changé pendant votre lecture. Vérifiez le texte mis à jour ci-dessous et envoyez à nouveau.",
    personal_data:
      "Votre message contient une adresse e-mail, un numéro de téléphone ou un numéro de commande. Retirez les données d’acheteur et réessayez.",
    secret:
      "Votre message semble contenir un mot de passe, un jeton d’accès ou une clé d’API. Retirez-le et réessayez. L’assistance n’en a jamais besoin.",
    invalid: "Vérifiez l’adresse e-mail et le message, puis réessayez.",
  },
  fallbackAddress:
    "l’adresse d’assistance indiquée sur la fiche de l’application",
  recent: "Demandes récentes",
  states: {
    sent: "envoyée",
    pending: "remise en cours de confirmation",
    failed: "non envoyée",
    unconfirmed: "remise non confirmée",
  },
  chat: "Discuter avec l’assistance",
  chatNote:
    "Ouvre une fenêtre de discussion de notre prestataire d’assistance. Rien sur votre boutique n’est partagé avant que vous écriviez.",
  chatFailed:
    "La discussion n’est pas disponible pour le moment. Utilisez le formulaire ci-dessus.",
};

const es = {
  heading: "Ayuda y reparación",
  intro:
    "PreStockIt revisa tu configuración y explica cómo corregir lo que encuentra. La mayoría de los problemas se resuelven en un minuto, sin escribir a nadie.",
  allGood:
    "No se encontraron problemas en las comprobaciones que PreStockIt puede hacer desde aquí.",
  checkAgain: "Comprobar de nuevo",
  checking: "Comprobando…",
  checkFailed: "La comprobación no terminó. Inténtalo de nuevo en un momento.",
  fixed: "Corregido: ",
  fixRunning: "En curso…",
  fixDone: "Hecho. Comprobando de nuevo…",
  fixFailed: "No funcionó. Sigue los pasos y luego elige Comprobar de nuevo.",
  fix: {
    theme_editor: "Abrir el editor de temas",
    check_placement: "Comprobar la página del producto ahora",
    sync: "Sincronizar productos",
    billing: "Abrir la página del plan",
    mail_log: "Mostrar el registro de envíos",
    ticket: "Pedir ayuda",
  },
  problems: {
    block_missing: {
      title: "Falta el botón de preventa en una página de producto",
      why: "El bloque Preventa no está en la plantilla de producto que se usa, así que los compradores no ven nada.",
      steps: [
        "Abre el editor de temas con el botón de abajo. Se abre en la plantilla de producto, listo para añadir el bloque Preventa.",
        "Coloca el bloque dentro de Información del producto, junto a los botones de compra, y guarda.",
        "Vuelve aquí y elige Comprobar de nuevo.",
      ],
    },
    proxy_path: {
      title:
        "El bloque no puede conectar con PreStockIt (ruta del proxy de la aplicación incorrecta)",
      why: "El bloque está en la página, pero su ajuste Ruta del proxy de la aplicación no coincide con la ruta que Shopify usa para esta aplicación.",
      steps: [
        "Abre el editor de temas y selecciona el bloque Preventa.",
        "Pon la ruta del proxy de la aplicación en {path}. No incluyas el dominio ni una barra final.",
        "Usa la misma ruta en Insignias de colección, Insignia de preventa destacada y Revisión del carrito si los usas, y guarda.",
        "Vuelve aquí y elige Comprobar de nuevo.",
      ],
    },
    block_hidden: {
      title: "El bloque de preventa está en la página pero oculto",
      why: "El bloque está en una parte de la plantilla que los compradores no ven.",
      steps: [
        "Abre el editor de temas y busca el bloque Preventa en la plantilla de producto.",
        "Arrástralo a la sección visible Información del producto y guarda.",
        "Vuelve aquí y elige Comprobar de nuevo.",
      ],
    },
    block_duplicate: {
      title: "El bloque de preventa aparece más de una vez",
      why: "Dos bloques Preventa en una plantilla muestran dos botones y confunden a los compradores.",
      steps: [
        "Abre el editor de temas y busca todos los bloques Preventa de la plantilla de producto.",
        "Deja solo uno y guarda.",
        "Vuelve aquí y elige Comprobar de nuevo.",
      ],
    },
    block_wrong_target: {
      title: "Un producto cambió de plantilla",
      why: "La última comprobación se hizo sobre una plantilla que este producto ya no usa.",
      steps: [
        "Sincroniza los productos con el botón de abajo para que PreStockIt lea la plantilla actual.",
        "Abre el producto en PreStockIt y elige Comprobar ubicación.",
      ],
    },
    block_unchecked: {
      title: "Una página de producto en preventa aún no se ha comprobado",
      why: "PreStockIt todavía no ha visto el botón en la página publicada de este producto.",
      steps: [
        "Elige el botón de abajo para comprobar la página publicada del producto.",
        "Si la comprobación detecta un problema, aparecerá aquí con su solución.",
      ],
    },
    catalog_sync: {
      title: "Los productos no están sincronizados",
      why: "PreStockIt no pudo terminar de leer tus productos. El stock y las ofertas pueden estar desactualizados.",
      steps: [
        "Sincroniza los productos con el botón de abajo.",
        "Si vuelve a fallar, espera un minuto e inténtalo una vez más. Después pide ayuda.",
      ],
    },
    offer_repair: {
      title: "Un cambio de preventa no terminó",
      why: "Se envió a Shopify un cambio de oferta y PreStockIt aún lo está confirmando.",
      steps: [
        "Sincroniza los productos con el botón de abajo. PreStockIt lee Shopify y completa o descarta el cambio. Nunca lo envía dos veces.",
        "Abre el producto afectado si todavía indica Requiere revisión.",
      ],
    },
    inventory_overdue: {
      title: "Hay actualizaciones de stock en espera",
      why: "Un cambio de inventario de Shopify lleva más de cinco minutos esperando. Los avisos pueden retrasarse.",
      steps: [
        "Sincroniza los productos con el botón de abajo para procesarlo ahora.",
        "Vuelve aquí y elige Comprobar de nuevo.",
      ],
    },
    alerts_failing: {
      title: "Algunos avisos de stock no se pudieron entregar",
      why: "El proveedor de correo rechazó algunos avisos tras varios intentos.",
      steps: [
        "Abre el registro de envíos con el botón de abajo para ver qué avisos fallaron.",
        "Reintenta desde el registro. Un aviso ya aceptado nunca se envía dos veces.",
        "Si fallan todos los avisos, pide ayuda: puede que haya que revisar el dominio de envío.",
      ],
    },
    alerts_some_failed: {
      title: "Unos pocos avisos de stock no se pudieron entregar",
      why: "No hay nada roto: los avisos enviados después salieron con normalidad. El proveedor de correo rechazó estas direcciones en concreto.",
      steps: [
        "Abre el registro de envíos con el botón de abajo para ver qué avisos fallaron.",
        "No hace falta hacer nada, salvo que quieras reintentar alguno desde el registro.",
      ],
    },
    alerts_no_sender: {
      title: "Hay avisos en espera pero el envío de correo está desactivado",
      why: "Hay compradores inscritos, pero esta instalación no tiene un remitente que funcione. No puedes cambiarlo desde la tienda.",
      steps: [
        "Pide ayuda con el botón de abajo. Tus diagnósticos se adjuntan automáticamente.",
      ],
    },
    alerts_waiting: {
      title: "Los avisos esperan a que haya stock",
      why: "No hay nada roto. Los avisos salen cuando Shopify indica que el artículo se puede volver a comprar en línea.",
      steps: [
        "Añade stock en Shopify en una ubicación que prepare pedidos en línea.",
        "Comprueba que el producto está activo y publicado en la tienda online.",
      ],
    },
    plan_blocked: {
      title: "No se pudo confirmar el plan",
      why: "PreStockIt no pudo confirmar un plan activo, así que las nuevas preventas están en pausa. Tu plan nunca se cambia automáticamente.",
      steps: [
        "Abre la página del plan con el botón de abajo y confirma el plan.",
        "Vuelve a abrir PreStockIt.",
      ],
    },
  },
  getHelp: "Recibir ayuda de una persona",
  ownerOnly:
    "Solo el propietario de la tienda puede enviar una solicitud de ayuda, porque incluye la configuración de la tienda.",
  topic: "¿De qué se trata?",
  topics: {
    setup: "Puesta en marcha",
    storefront: "Botón o tema",
    alerts: "Avisos de stock",
    orders: "Pedidos en preventa",
    billing: "Plan y facturación",
    other: "Otra cosa",
  },
  contact: "Correo electrónico para nuestra respuesta",
  message: "¿Qué ocurrió?",
  messageHint:
    "Describe el problema. No incluyas nombres de compradores, correos electrónicos ni números de pedido.",
  language: "Idioma de la respuesta",
  review: "Revisar lo que se enviará",
  previewTitle: "Esto es exactamente lo que se enviará a {address}",
  previewNote:
    "Contiene tu mensaje, códigos de estado y tu configuración guardada. No contiene datos de compradores.",
  consent: "He leído este texto y acepto enviarlo al soporte de PreStockIt.",
  send: "Enviar a soporte",
  sending: "Enviando…",
  sent: "Enviado. Tu número de solicitud es {ticket}. Respondemos por correo electrónico.",
  pending:
    "Guardado como {ticket}. La entrega se está confirmando y se reintentará automáticamente. No hace falta enviarlo de nuevo.",
  reasons: {
    limit:
      "Has enviado varias solicitudes hoy. Responde a nuestro correo o escribe a {address}.",
    unavailable:
      "El correo de soporte no está configurado aquí. Escribe a {address}.",
    blocked:
      "Esta instalación de prueba no puede enviar correo. Escribe a {address}.",
    failed: "No se pudo enviar la solicitud. Escribe a {address}.",
    changed:
      "Tus diagnósticos cambiaron mientras leías. Revisa el texto actualizado de abajo y envía de nuevo.",
    personal_data:
      "Tu mensaje contiene un correo electrónico, un número de teléfono o un número de pedido. Quita los datos de compradores e inténtalo de nuevo.",
    secret:
      "Tu mensaje parece contener una contraseña, un token de acceso o una clave de API. Quítalo e inténtalo de nuevo. El soporte nunca lo necesita.",
    invalid: "Revisa el correo electrónico y el mensaje, e inténtalo de nuevo.",
  },
  fallbackAddress: "la dirección de soporte de la ficha de la aplicación",
  recent: "Solicitudes recientes",
  states: {
    sent: "enviada",
    pending: "confirmando la entrega",
    failed: "no enviada",
    unconfirmed: "entrega sin confirmar",
  },
  chat: "Chatear con soporte",
  chatNote:
    "Abre una ventana de chat de nuestro proveedor de soporte. No se comparte nada de tu tienda hasta que escribas.",
  chatFailed:
    "El chat no está disponible en este momento. Usa el formulario de arriba.",
};

export const copy = { en, fr, es };
