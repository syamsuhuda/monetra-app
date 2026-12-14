import { EXPENSE_CATEGORIES } from '../../constants/categories';

export const AI_AGENT_TOOLS = [
  {
    name: 'record_transactions',
    description:
      'Mencatat 1 atau beberapa transaksi BARU (pengeluaran, pemasukan, atau transfer antar dompet). DILARANG memanggil tool ini jika: (1) user memiliki >= 2 dompet aktif dan belum menyebut dompet secara eksplisit (wajib tanya dompet dulu!), atau (2) user sedang mengoreksi/meralat transaksi yang sudah tercatat (wajib panggil update_transaction!).',
    parameters: {
      type: 'OBJECT',
      properties: {
        transactions: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              type: { type: 'STRING', enum: ['expense', 'income', 'transfer'] },
              description: { type: 'STRING' },
              amount: { type: 'NUMBER' },
              wallet_name: { type: 'STRING' },
              target_wallet_name: { type: 'STRING' },
              category: {
                type: 'STRING',
                enum: [...EXPENSE_CATEGORIES],
                description:
                  'Kategori pengeluaran kanonik. WAJIB pilih dari enum EXPENSE_CATEGORIES untuk transaksi expense.',
              },
              category_name: { type: 'STRING' },
              date_iso: {
                type: 'STRING',
                description: 'Opsional ISO 8601 WIB (YYYY-MM-DDTHH:mm:ss+07:00) jika tanggal lampau',
              },
            },
            required: ['type', 'description', 'amount', 'wallet_name'],
          },
        },
        confirm_duplicate: {
          type: 'BOOLEAN',
          description:
            'Set true HANYA jika user secara eksplisit mengonfirmasi ingin mencatat ulang transaksi identik setelah sebelumnya muncul peringatan DUPLICATE_TRANSACTION_DETECTED.',
        },
      },
      required: ['transactions'],
    },
  },
  {
    name: 'apply_split_bill',
    description:
      'Memetakan pembagian item untuk draft struk aktif. PENTING: jika 1 item dibagi 2 orang (misal "pie dibagi 2 dengan hakim"), kirim share_ratio: 0.5 untuk Saya dan share_ratio: 0.5 untuk Hakim. Jika dibagi 3, kirim share_ratio: 0.333333.',
    parameters: {
      type: 'OBJECT',
      properties: {
        draft_id: { type: 'STRING' },
        mode: { type: 'STRING', enum: ['by_item', 'equal'] },
        equal_count: { type: 'NUMBER' },
        assignments: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              person_name: { type: 'STRING' },
              is_self: { type: 'BOOLEAN' },
              items: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    item_index: {
                      type: 'NUMBER',
                      description: 'Nomor urut item (1-based) dari daftar item struk aktif',
                    },
                    qty: { type: 'NUMBER' },
                    share_ratio: { type: 'NUMBER' },
                    share_numerator: {
                      type: 'NUMBER',
                      description: 'Opsional pembilang pecahan untuk pembagian bersama (misal 1 untuk 1/3).',
                    },
                    share_denominator: {
                      type: 'NUMBER',
                      description: 'Opsional penyebut pecahan untuk pembagian bersama (misal 3 untuk 1/3).',
                    },
                  },
                  required: ['item_index'],
                },
              },
            },
            required: ['person_name', 'is_self', 'items'],
          },
        },
      },
      required: ['draft_id', 'mode'],
    },
  },
  {
    name: 'reconcile_wallet',
    description:
      'Membuat permintaan konfirmasi perubahan/koreksi/reset saldo dompet secara langsung di luar transaksi normal (WAJIB konfirmasi user, belum mengubah saldo secara langsung). Mendukung 1 dompet, beberapa dompet, atau semua dompet.',
    parameters: {
      type: 'OBJECT',
      properties: {
        mode: {
          type: 'STRING',
          enum: ['absolute', 'relative_add', 'relative_subtract'],
          description:
            'absolute: ubah saldo MENJADI target_balance; relative_add: tambahkan saldo saat ini sebesar amount (misal saldo -5jt + 5jt = 0); relative_subtract: kurangi saldo saat ini sebesar amount.',
        },
        wallet_name: {
          type: 'STRING',
          description: 'Nama dompet target, atau "semua" jika mereset/mengubah seluruh dompet.',
        },
        amount: {
          type: 'NUMBER',
          description: 'Nominal delta positif untuk mode relative_add atau relative_subtract.',
        },
        target_balance: {
          type: 'NUMBER',
          description: 'Nominal saldo akhir untuk mode absolute.',
        },
        all_wallets: { type: 'BOOLEAN' },
        adjustments: {
          type: 'ARRAY',
          description: 'Opsional daftar perubahan jika lebih dari 1 dompet dengan nominal berbeda.',
          items: {
            type: 'OBJECT',
            properties: {
              wallet_name: { type: 'STRING' },
              target_balance: { type: 'NUMBER' },
            },
            required: ['wallet_name', 'target_balance'],
          },
        },
        reason: { type: 'STRING', description: 'Opsional alasan perubahan saldo.' },
      },
    },
  },
  {
    name: 'settle_receivable',
    description: 'Mencatat pelunasan piutang/talangan dari teman.',
    parameters: {
      type: 'OBJECT',
      properties: {
        debtor_name: { type: 'STRING' },
        amount: { type: 'NUMBER' },
        wallet_name: { type: 'STRING' },
      },
      required: ['debtor_name'],
    },
  },
  {
    name: 'record_quick_talangan',
    description: 'Mencatat talangan/piutang cepat ke teman tanpa foto struk.',
    parameters: {
      type: 'OBJECT',
      properties: {
        debtor_name: { type: 'STRING' },
        amount: { type: 'NUMBER' },
        description: { type: 'STRING' },
        wallet_name: { type: 'STRING' },
      },
      required: ['debtor_name', 'amount', 'description', 'wallet_name'],
    },
  },
  {
    name: 'get_balances',
    description:
      'Membaca saldo dompet aktif LIVE terbaru langsung dari database Supabase (sumber kebenaran tunggal). Gunakan saat user meminta memeriksa ulang saldo, menanyakan saldo dompet tertentu, atau memverifikasi angka saldo.',
    parameters: {
      type: 'OBJECT',
      properties: {
        wallet_name: {
          type: 'STRING',
          description:
            'Opsional nama/slug dompet spesifik (misal "BCA", "GoPay", "Tunai"). Kosongkan untuk melihat semua dompet aktif beserta totalnya.',
        },
      },
    },
  },
  {
    name: 'query_financial_data',
    description:
      'Mengambil ringkasan & riwayat transaksi untuk menjawab pertanyaan analitis (kategori paling boros, total pengeluaran, pencarian transaksi).',
    parameters: {
      type: 'OBJECT',
      properties: {
        period: {
          type: 'STRING',
          enum: ['today', 'this_week', 'last_week', 'this_month', 'last_month', 'custom'],
        },
        start_date: { type: 'STRING' },
        end_date: { type: 'STRING' },
        category_name: { type: 'STRING' },
        wallet_name: { type: 'STRING' },
        search_keyword: { type: 'STRING' },
        limit: { type: 'NUMBER' },
      },
    },
  },
  {
    name: 'cancel_pending_receipt',
    description: 'Membatalkan draft struk aktif atau keluar dari mode split bill.',
    parameters: {
      type: 'OBJECT',
      properties: {
        draft_id: { type: 'STRING' },
      },
      required: ['draft_id'],
    },
  },
  {
    name: 'set_category_budget',
    description:
      'Mengatur atau memperbarui batas anggaran (budget) bulanan untuk satu kategori pengeluaran kanonik.',
    parameters: {
      type: 'OBJECT',
      properties: {
        category: {
          type: 'STRING',
          enum: [...EXPENSE_CATEGORIES],
          description: 'Kategori pengeluaran kanonik dari EXPENSE_CATEGORIES.',
        },
        monthly_limit: {
          type: 'NUMBER',
          description: 'Batas nominal budget bulanan dalam Rupiah (bilangan bulat positif).',
        },
      },
      required: ['category', 'monthly_limit'],
    },
  },
  {
    name: 'get_budget_status',
    description:
      'Melihat daftar budget bulanan beserta pengeluaran aktual, sisa anggaran, dan persentase pemakaian.',
    parameters: {
      type: 'OBJECT',
      properties: {
        month: {
          type: 'STRING',
          description: 'Opsional format YYYY-MM (default bulan WIB saat ini).',
        },
      },
    },
  },
  {
    name: 'record_debt',
    description:
      'Mencatat utang baru (payable = Bos berutang ke orang lain) atau piutang baru (receivable = orang lain berutang ke Bos) secara atomik. PENTING: Pinjaman & piutang BUKAN pengeluaran/pemasukan. Jika affects_wallet = true, saldo dompet otomatis disesuaikan (receivable: kurangi saldo dompet; payable: tambah saldo dompet). JANGAN menebak dompet jika user belum menyebutkannya.',
    parameters: {
      type: 'OBJECT',
      properties: {
        direction: {
          type: 'STRING',
          enum: ['payable', 'receivable'],
          description: 'payable jika Bos yang berutang; receivable jika orang lain yang berutang ke Bos.',
        },
        counterparty_name: { type: 'STRING' },
        total_amount: { type: 'NUMBER' },
        due_date: {
          type: 'STRING',
          description: 'Opsional tanggal jatuh tempo YYYY-MM-DD.',
        },
        affects_wallet: {
          type: 'BOOLEAN',
          description:
            'true jika uang keluar dari dompet (meminjamkan/receivable) atau masuk ke dompet (pinjaman tunai/payable); false jika ditalangi/non-kas atau mencatat tanpa ubah saldo.',
        },
        wallet_name: {
          type: 'STRING',
          description: 'WAJIB diisi jika affects_wallet = true. Jangan menebak dompet.',
        },
        note: { type: 'STRING' },
      },
      required: ['direction', 'counterparty_name', 'total_amount', 'affects_wallet'],
    },
  },
  {
    name: 'update_debt',
    description:
      'Memperbarui atau meralat catatan utang/piutang aktif milik user (nominal, dompet asal/tujuan, affectsWallet, catatan, atau jatuh tempo) secara atomik. WAJIB panggil tool ini (BUKAN record_debt!) saat user meralat atau melengkapi detail dompet/nominal dari pinjaman yang baru saja dicatat (misal "saya tf melalui bca", "ralat nominal jadi 5 juta", "ubah jatuh tempo ke 2026-12-01").',
    parameters: {
      type: 'OBJECT',
      properties: {
        personName: {
          type: 'STRING',
          description: 'Nama orang/pihak pada catatan utang/piutang yang ingin diubah.',
        },
        debtId: {
          type: 'STRING',
          description: 'Opsional UUID catatan pinjaman jika user memilih item spesifik.',
        },
        amount: {
          type: 'NUMBER',
          description: 'Opsional nominal total baru dalam Rupiah LITERAL.',
        },
        walletName: {
          type: 'STRING',
          description:
            'Opsional nama dompet aktif (misal BCA, GoPay, Tunai) jika user menyebut dompet transfer/asal.',
        },
        affectsWallet: {
          type: 'BOOLEAN',
          description:
            'Opsional true jika pinjaman memengaruhi saldo dompet, false jika non-kas.',
        },
        note: { type: 'STRING', description: 'Opsional catatan baru.' },
        dueDate: {
          type: 'STRING',
          description: 'Opsional tanggal jatuh tempo baru format YYYY-MM-DD.',
        },
      },
      required: ['personName'],
    },
  },
  {
    name: 'delete_debt',
    description:
      'Menghapus atau membatalkan catatan utang/piutang aktif milik user secara atomik (dan mengembalikan saldo dompet bila affects_wallet = true). WAJIB panggil tool ini saat user meminta menghapus, membatalkan, atau membersihkan catatan utang/piutang ganda. DILARANG mengklaim sudah menghapus tanpa memanggil tool ini.',
    parameters: {
      type: 'OBJECT',
      properties: {
        personName: {
          type: 'STRING',
          description: 'Nama orang/pihak pada catatan utang/piutang yang ingin dihapus.',
        },
        debtId: {
          type: 'STRING',
          description: 'Opsional UUID catatan pinjaman jika sudah diketahui secara spesifik.',
        },
        noteKeyword: {
          type: 'STRING',
          description:
            'Opsional kata kunci catatan/dompet (misal "BCA" atau "non-kas") untuk membedakan bila ada >1 catatan aktif.',
        },
        reason: { type: 'STRING', description: 'Opsional alasan penghapusan.' },
      },
      required: ['personName'],
    },
  },
  {
    name: 'pay_debt',
    description:
      'Mencatat pembayaran cicilan (parsial) atau pelunasan penuh utang (payable = Utangku) maupun piutang (receivable = Dipinjam Teman) secara atomik dan memperbarui saldo dompet. Jika user memiliki >= 2 dompet aktif dan tidak menyebut dompet, JANGAN menebak dompet — tanyakan dulu dompet mana yang dipakai. WAJIB ekstrak counterparty_name hanya berupa nama orang/pihak saja (JANGAN sertakan kata "hutang"/"utang").',
    parameters: {
      type: 'OBJECT',
      properties: {
        counterparty_name: {
          type: 'STRING',
          description: 'Nama orang/pihak saja (contoh: "Syamsu", "Budi").',
        },
        direction: {
          type: 'STRING',
          enum: ['receivable', 'payable'],
          description:
            'receivable jika teman membayar/mencicil utangnya ke Bos (misal "syamsu bayar hutang 2 juta"); payable jika Bos membayar utang ke teman (misal "aku bayar hutang ke budi 50rb").',
        },
        wallet_name: {
          type: 'STRING',
          description:
            'Nama dompet yang disebut user (misal BCA, GoPay, Tunai). Jangan menebak jika user belum menyebut dompet.',
        },
        amount: {
          type: 'NUMBER',
          description:
            'Nominal pembayaran dalam Rupiah LITERAL (contoh: "100" -> 100, "100rb" -> 100000, "2 juta" -> 2000000). Kosongkan hanya jika pelunasan penuh tanpa nominal.',
        },
        note: { type: 'STRING' },
      },
      required: ['counterparty_name'],
    },
  },
  {
    name: 'prepare_wallet_reconciliation',
    description:
      'Menyiapkan kartu pratinjau rekonsiliasi saldo untuk 1 dompet saat user menyebutkan saldo nyata/asli saat ini (misal "Saldo BCA aslinya 2.450.000", "Uang cash di dompet tinggal 185rb", "Cocokkan saldo GoPay jadi 500k"). READ-ONLY: TIDAK mengubah saldo secara langsung sebelum user menekan tombol konfirmasi pada kartu chat.',
    parameters: {
      type: 'OBJECT',
      properties: {
        walletName: {
          type: 'STRING',
          description:
            'Nama dompet persis dari daftar Dompet Aktif yang disebut user (contoh: "BCA", "Tunai", "GoPay"). JANGAN menebak jika tidak disebut.',
        },
        actualBalance: {
          type: 'NUMBER',
          description:
            'Nominal saldo nyata saat ini dalam Rupiah LITERAL sesuai teks user (boleh 0 jika user menyebut saldo 0/habis/kosong).',
        },
        note: {
          type: 'STRING',
          description: 'Opsional catatan singkat dari user.',
        },
      },
      required: ['walletName', 'actualBalance'],
    },
  },
  {
    name: 'update_transaction',
    description:
      'Memperbarui/mengoreksi 1 transaksi yang SUDAH tercatat secara atomik (mengganti dompet, nominal, deskripsi, kategori, atau tipe) dengan drift = 0 tanpa membuat duplikat. WAJIB panggil tool ini (DILARANG memanggil record_transactions!) saat user mengoreksi atau meralat transaksi yang baru saja dicatat (misal "esteh itu dari dompet gopay", "salah dompet harusnya tunai", "bukan bca tapi gopay", "ralat nominal jadi 50rb").',
    parameters: {
      type: 'OBJECT',
      properties: {
        transaction_id: {
          type: 'STRING',
          description:
            'UUID transaksi yang akan diubah (ambil persis dari daftar [TRANSAKSI TERBARU] atau hasil query_financial_data).',
        },
        wallet_name: {
          type: 'STRING',
          description:
            'Opsional nama dompet baru yang benar dari daftar Dompet Aktif (misal "GoPay", "Tunai", "BCA").',
        },
        amount: {
          type: 'NUMBER',
          description: 'Opsional nominal baru dalam Rupiah LITERAL positif.',
        },
        description: {
          type: 'STRING',
          description: 'Opsional deskripsi/item baru.',
        },
        category: {
          type: 'STRING',
          enum: [...EXPENSE_CATEGORIES],
          description: 'Opsional kategori pengeluaran kanonik baru.',
        },
        category_name: {
          type: 'STRING',
          description: 'Opsional nama kategori baru.',
        },
        type: {
          type: 'STRING',
          enum: ['expense', 'income'],
          description: 'Opsional tipe baru (expense atau income).',
        },
      },
      required: ['transaction_id'],
    },
  },
  {
    name: 'delete_transaction',
    description:
      'Menghapus/membatalkan 1 transaksi yang sudah tercatat secara atomik dan mengembalikan saldo dompetnya. Panggil tool ini saat user meminta membatalkan atau menghapus transaksi tertentu yang baru dicatat (misal "batalkan esteh tadi", "hapus transaksi barusan").',
    parameters: {
      type: 'OBJECT',
      properties: {
        transaction_id: {
          type: 'STRING',
          description: 'UUID transaksi yang akan dihapus (ambil dari [TRANSAKSI TERBARU] atau query_financial_data).',
        },
        reason: {
          type: 'STRING',
          description: 'Opsional alasan pembatalan.',
        },
      },
      required: ['transaction_id'],
    },
  },
  {
    name: 'list_recurring_bills',
    description:
      'Menampilkan daftar tagihan rutin aktif/jeda beserta nominal estimasi, siklus, tanggal jatuh tempo WIB, dan total komitmen bulan ini. Panggil saat user bertanya soal tagihan rutin, langganan, atau tagihan jatuh tempo.',
    parameters: {
      type: 'OBJECT',
      properties: {
        active_only: {
          type: 'BOOLEAN',
          description: 'Jika true hanya tampilkan tagihan aktif (default true).',
        },
      },
    },
  },
  {
    name: 'pay_recurring_bill',
    description:
      'Menandai 1 tagihan rutin spesifik sebagai sudah dibayar secara atomik: mencatat pengeluaran organik sebesar nominal bayar aktual, memotong saldo dompet, dan memajukan jadwal jatuh tempo berikutnya. HANYA panggil saat user secara eksplisit menyebut nama tagihan (misal "sudah bayar tagihan spotify", "bayar domain 215rb pakai bca") ATAU me-reply pesan pengingat tagihan spesifik. JANGAN menebak tagihan jika pesan hanya "sudah bayar" tanpa konteks.',
    parameters: {
      type: 'OBJECT',
      properties: {
        bill_id: {
          type: 'STRING',
          description: 'UUID tagihan rutin dari [TAGIHAN RUTIN AKTIF] (opsional jika bill_name diberikan).',
        },
        bill_name: {
          type: 'STRING',
          description: 'Nama tagihan rutin yang dibayar (misal "Spotify", "Sewa VPS", "Domain").',
        },
        wallet_name: {
          type: 'STRING',
          description: 'Opsional nama dompet yang dipakai membayar (kosongkan jika user tidak menyebut dompet agar memakai dompet utama tagihan).',
        },
        actual_amount: {
          type: 'NUMBER',
          description: 'Opsional nominal bayar aktual jika user menyebut nominal berbeda dari estimasi template (angka bulat Rupiah > 0).',
        },
        paid_date: {
          type: 'STRING',
          description: 'Opsional tanggal bayar YYYY-MM-DD (WIB). Kosongkan untuk hari ini.',
        },
      },
    },
  },
];
