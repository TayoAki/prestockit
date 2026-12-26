// Merchant-facing words for the guided switch, in English, French and
// Spanish. Amounts are formatted by the panel in US dollars.
export const copy = {
  en: {
    heading: "Switch from another app",
    intro:
      "Move your preorders and waiting lists to PreStockIt without a gap for buyers. Work through the list in order. PreStockIt never edits your theme code.",
    source: "Which app are you moving from?",
    sources: {
      stoq: "STOQ",
      preorder_app: "Another preorder app",
      waitlist_app: "Another back-in-stock or waitlist app",
    },
    progress: "{done} of {total} steps done",
    detected: "detected automatically",
    saved: "Saved.",
    saveFailed: "Could not save. Try again.",
    readOnly: "You can view this list. Editing it needs product access.",
    steps: {
      note_setup: {
        title: "Write down what the old app does today",
        detail:
          "List the products on preorder with their ship dates, the size of each waiting list and any emails the old app sends.",
      },
      export_waitlist: {
        title: "Export your waiting list",
        detail:
          "Download the waiting list from the old app as a CSV file with the sign-up dates. Check the file in Migration tools before you rely on it. Only people who asked for an alert may receive one.",
      },
      add_block: {
        title: "Add the Preorder block to your product template",
        detail:
          "Use the theme editor. The block is an app block, so removing it later leaves your theme exactly as it was.",
      },
      recreate_offers: {
        title: "Recreate each preorder offer as a draft",
        detail:
          "Create a draft for every product on your list with its ship date. Drafts do not sell until you publish them.",
      },
      test_alert: {
        title: "Send yourself a test alert",
        detail:
          "Send a test from Waitlists and notifications and check that it arrives and looks right.",
      },
      check_page: {
        title: "Check a live product page",
        detail:
          "Open a product in PreStockIt and choose Check placement. It confirms that one working button shows to buyers.",
      },
      hide_old: {
        title: "Turn off the old app's button",
        detail:
          "In the theme editor, switch off the old app's app embed or remove its block, so buyers never see two buttons.",
      },
      publish: {
        title: "Publish your offers",
        detail:
          "Publish each draft. New preorders now come through PreStockIt.",
      },
      finish_open_orders: {
        title: "Finish the orders the old app took",
        detail:
          "Keep the old app installed until every preorder it took is fulfilled and any remaining balance is collected. Uninstalling early can strand those orders.",
      },
      uninstall_old: {
        title: "Uninstall the old app",
        detail:
          "Uninstall it from Shopify settings. That also ends its subscription.",
      },
    },
    compare: "Compare the monthly cost",
    compareIntro:
      "Uses your own volumes from the last 30 days. Change the numbers to plan ahead.",
    orders: "Preorder orders per month",
    alerts: "Stock alerts sent per month",
    current: "What you pay the other app each month, in US dollars (optional)",
    run: "Compare",
    invalid: "Enter whole numbers for orders and alerts.",
    failed: "The comparison could not be made. Try again.",
    oursLine: "PreStockIt: {amount} per month on the {plan} plan.",
    oursMissing:
      "PreStockIt prices for these volumes are not published in the app yet. See the app listing.",
    theirsEntered: "The other app: {amount} per month, as you entered.",
    theirsListed:
      "The other app: {amount} per month on its {plan} plan, from its published prices on {date}. Check its listing for the current price.",
    theirsMissing: "Enter what you pay the other app to see the difference.",
    saving:
      "At these volumes you would pay {amount} less each month, {year} less each year.",
    costlier:
      "At these volumes PreStockIt would cost {amount} more each month.",
    same: "At these volumes the monthly cost is the same.",
    noAutoChange:
      "Your plan is never changed automatically, and you see the exact charge before you approve it in Shopify.",
  },
  fr: {
    heading: "Passer d’une autre application",
    intro:
      "Transférez vos précommandes et vos listes d’attente vers PreStockIt sans interruption pour les acheteurs. Suivez la liste dans l’ordre. PreStockIt ne modifie jamais le code de votre thème.",
    source: "Quelle application quittez-vous ?",
    sources: {
      stoq: "STOQ",
      preorder_app: "Une autre application de précommande",
      waitlist_app:
        "Une autre application de retour en stock ou de liste d’attente",
    },
    progress: "{done} étapes terminées sur {total}",
    detected: "détecté automatiquement",
    saved: "Enregistré.",
    saveFailed: "Enregistrement impossible. Réessayez.",
    readOnly:
      "Vous pouvez consulter cette liste. La modifier nécessite l’accès aux produits.",
    steps: {
      note_setup: {
        title: "Notez ce que fait l’ancienne application aujourd’hui",
        detail:
          "Listez les produits en précommande avec leur date d’expédition, la taille de chaque liste d’attente et les e-mails envoyés par l’ancienne application.",
      },
      export_waitlist: {
        title: "Exportez votre liste d’attente",
        detail:
          "Téléchargez la liste d’attente de l’ancienne application au format CSV avec les dates d’inscription. Vérifiez le fichier dans les outils de migration avant de vous y fier. Seules les personnes ayant demandé une alerte peuvent en recevoir une.",
      },
      add_block: {
        title: "Ajoutez le bloc Précommande à votre modèle de produit",
        detail:
          "Utilisez l’éditeur de thème. Le bloc est un bloc d’application : le retirer plus tard laisse votre thème exactement comme avant.",
      },
      recreate_offers: {
        title: "Recréez chaque offre de précommande en brouillon",
        detail:
          "Créez un brouillon pour chaque produit de votre liste avec sa date d’expédition. Les brouillons ne vendent rien tant qu’ils ne sont pas publiés.",
      },
      test_alert: {
        title: "Envoyez-vous une alerte de test",
        detail:
          "Envoyez un test depuis Listes d’attente et notifications et vérifiez qu’il arrive et s’affiche correctement.",
      },
      check_page: {
        title: "Vérifiez une page produit en ligne",
        detail:
          "Ouvrez un produit dans PreStockIt et choisissez Vérifier l’emplacement. Cela confirme qu’un seul bouton fonctionnel s’affiche pour les acheteurs.",
      },
      hide_old: {
        title: "Désactivez le bouton de l’ancienne application",
        detail:
          "Dans l’éditeur de thème, désactivez l’extension de l’ancienne application ou retirez son bloc, afin que les acheteurs ne voient jamais deux boutons.",
      },
      publish: {
        title: "Publiez vos offres",
        detail:
          "Publiez chaque brouillon. Les nouvelles précommandes passent désormais par PreStockIt.",
      },
      finish_open_orders: {
        title: "Terminez les commandes prises par l’ancienne application",
        detail:
          "Gardez l’ancienne application installée jusqu’à ce que chaque précommande qu’elle a prise soit expédiée et que tout solde restant soit encaissé. La désinstaller trop tôt peut bloquer ces commandes.",
      },
      uninstall_old: {
        title: "Désinstallez l’ancienne application",
        detail:
          "Désinstallez-la depuis les paramètres Shopify. Cela met aussi fin à son abonnement.",
      },
    },
    compare: "Comparer le coût mensuel",
    compareIntro:
      "Utilise vos propres volumes des 30 derniers jours. Modifiez les chiffres pour anticiper.",
    orders: "Commandes en précommande par mois",
    alerts: "Alertes de stock envoyées par mois",
    current:
      "Ce que vous payez à l’autre application chaque mois, en dollars américains (facultatif)",
    run: "Comparer",
    invalid: "Saisissez des nombres entiers pour les commandes et les alertes.",
    failed: "La comparaison n’a pas pu être faite. Réessayez.",
    oursLine: "PreStockIt : {amount} par mois avec le forfait {plan}.",
    oursMissing:
      "Les prix de PreStockIt pour ces volumes ne sont pas encore publiés dans l’application. Consultez la fiche de l’application.",
    theirsEntered:
      "L’autre application : {amount} par mois, d’après votre saisie.",
    theirsListed:
      "L’autre application : {amount} par mois avec son forfait {plan}, d’après ses prix publiés le {date}. Vérifiez sa fiche pour le prix actuel.",
    theirsMissing:
      "Saisissez ce que vous payez à l’autre application pour voir la différence.",
    saving:
      "Avec ces volumes, vous paieriez {amount} de moins chaque mois, soit {year} de moins par an.",
    costlier:
      "Avec ces volumes, PreStockIt coûterait {amount} de plus chaque mois.",
    same: "Avec ces volumes, le coût mensuel est identique.",
    noAutoChange:
      "Votre forfait n’est jamais modifié automatiquement, et vous voyez le montant exact avant de l’approuver dans Shopify.",
  },
  es: {
    heading: "Cambiar desde otra aplicación",
    intro:
      "Pasa tus preventas y listas de espera a PreStockIt sin interrupciones para los compradores. Sigue la lista en orden. PreStockIt nunca modifica el código de tu tema.",
    source: "¿Desde qué aplicación te cambias?",
    sources: {
      stoq: "STOQ",
      preorder_app: "Otra aplicación de preventa",
      waitlist_app: "Otra aplicación de reposición o lista de espera",
    },
    progress: "{done} de {total} pasos completados",
    detected: "detectado automáticamente",
    saved: "Guardado.",
    saveFailed: "No se pudo guardar. Inténtalo de nuevo.",
    readOnly:
      "Puedes ver esta lista. Para editarla necesitas acceso a productos.",
    steps: {
      note_setup: {
        title: "Anota lo que hace hoy la aplicación anterior",
        detail:
          "Haz una lista de los productos en preventa con su fecha de envío, el tamaño de cada lista de espera y los correos que envía la aplicación anterior.",
      },
      export_waitlist: {
        title: "Exporta tu lista de espera",
        detail:
          "Descarga la lista de espera de la aplicación anterior en un archivo CSV con las fechas de inscripción. Comprueba el archivo en las herramientas de migración antes de confiar en él. Solo quienes pidieron un aviso pueden recibirlo.",
      },
      add_block: {
        title: "Añade el bloque Preventa a tu plantilla de producto",
        detail:
          "Usa el editor de temas. El bloque es un bloque de aplicación: si lo quitas más adelante, tu tema queda exactamente como estaba.",
      },
      recreate_offers: {
        title: "Vuelve a crear cada oferta de preventa como borrador",
        detail:
          "Crea un borrador para cada producto de tu lista con su fecha de envío. Los borradores no venden hasta que los publicas.",
      },
      test_alert: {
        title: "Envíate un aviso de prueba",
        detail:
          "Envía una prueba desde Listas de espera y notificaciones y comprueba que llega y se ve bien.",
      },
      check_page: {
        title: "Comprueba una página de producto publicada",
        detail:
          "Abre un producto en PreStockIt y elige Comprobar ubicación. Confirma que los compradores ven un solo botón que funciona.",
      },
      hide_old: {
        title: "Desactiva el botón de la aplicación anterior",
        detail:
          "En el editor de temas, desactiva la extensión de la aplicación anterior o quita su bloque, para que los compradores nunca vean dos botones.",
      },
      publish: {
        title: "Publica tus ofertas",
        detail:
          "Publica cada borrador. Las nuevas preventas ya pasan por PreStockIt.",
      },
      finish_open_orders: {
        title: "Completa los pedidos que tomó la aplicación anterior",
        detail:
          "Mantén instalada la aplicación anterior hasta que se envíe cada preventa que tomó y se cobre cualquier saldo pendiente. Desinstalarla antes puede dejar esos pedidos sin gestionar.",
      },
      uninstall_old: {
        title: "Desinstala la aplicación anterior",
        detail:
          "Desinstálala desde la configuración de Shopify. Eso también termina su suscripción.",
      },
    },
    compare: "Comparar el coste mensual",
    compareIntro:
      "Usa tus propios volúmenes de los últimos 30 días. Cambia las cifras para planificar.",
    orders: "Pedidos en preventa al mes",
    alerts: "Avisos de stock enviados al mes",
    current:
      "Lo que pagas a la otra aplicación cada mes, en dólares estadounidenses (opcional)",
    run: "Comparar",
    invalid: "Introduce números enteros para pedidos y avisos.",
    failed: "No se pudo hacer la comparación. Inténtalo de nuevo.",
    oursLine: "PreStockIt: {amount} al mes con el plan {plan}.",
    oursMissing:
      "Los precios de PreStockIt para estos volúmenes aún no están publicados en la aplicación. Consulta la ficha de la aplicación.",
    theirsEntered: "La otra aplicación: {amount} al mes, según indicaste.",
    theirsListed:
      "La otra aplicación: {amount} al mes con su plan {plan}, según sus precios publicados el {date}. Consulta su ficha para ver el precio actual.",
    theirsMissing:
      "Indica lo que pagas a la otra aplicación para ver la diferencia.",
    saving:
      "Con estos volúmenes pagarías {amount} menos cada mes, {year} menos al año.",
    costlier: "Con estos volúmenes PreStockIt costaría {amount} más cada mes.",
    same: "Con estos volúmenes el coste mensual es el mismo.",
    noAutoChange:
      "Tu plan nunca se cambia automáticamente, y ves el cargo exacto antes de aprobarlo en Shopify.",
  },
};
