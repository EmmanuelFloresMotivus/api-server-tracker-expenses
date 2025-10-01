const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const dotenv = require('dotenv');
const crypto = require('crypto');

// Cargar variables de entorno desde el archivo .env
dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;
const API_PREFIX = '/api/expenses';

// Middleware
app.use(cors()); // Habilitar CORS para que el frontend React pueda conectarse
app.use(express.json()); // Habilitar el parseo de JSON en el cuerpo de las peticiones

// --- CONEXIÓN A POSTGRESQL ---
const pool = new Pool({
  user: process.env.PG_USER,
  host: process.env.PG_HOST,
  database: process.env.PG_DATABASE,
  password: process.env.PG_PASSWORD,
  port: process.env.PG_PORT,
});

// Verificar conexión a la base de datos
pool.connect((err, client, release) => {
  if (err) {
    console.error('Error conectando a PostgreSQL:', err.stack);
    console.log('Asegúrate de que Docker Compose (PostgreSQL) esté funcionando y las variables .env sean correctas.');
  } else {
    console.log('Conectado a PostgreSQL exitosamente!');
    release();
  }
});

/**
 * Función auxiliar para inicializar la base de datos (crear tablas si no existen)
 * En un entorno de producción real, esto se haría con migraciones.
 */
const initializeDatabase = async () => {
    try {
        // Tabla de Gastos
        await pool.query(`
            CREATE TABLE IF NOT EXISTS expenses (
                id SERIAL PRIMARY KEY,
                owner_id VARCHAR(255) NOT NULL,
                description VARCHAR(255) NOT NULL,
                total_amount DECIMAL(10, 2) NOT NULL,
                share_key VARCHAR(8) UNIQUE NOT NULL,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);
        
        // Tabla de Pagos (relacionada con Gastos)
        await pool.query(`
            CREATE TABLE IF NOT EXISTS payments (
                id SERIAL PRIMARY KEY,
                expense_id INTEGER REFERENCES expenses(id) ON DELETE CASCADE,
                amount DECIMAL(10, 2) NOT NULL,
                description VARCHAR(255),
                date TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);
        console.log("Tablas de 'expenses' y 'payments' verificadas/creadas.");
    } catch (err) {
        console.error("Error al inicializar la base de datos:", err.stack);
    }
};

// --- RUTA API AUXILIAR PARA OBTENER GASTOS COMPLETOS ---
const getExpenseById = async (expenseId) => {
    // Consulta para obtener el gasto principal
    const expenseQuery = 'SELECT id, owner_id AS "ownerId", description, total_amount AS "totalAmount", share_key AS "shareKey" FROM expenses WHERE id = $1';
    const expenseResult = await pool.query(expenseQuery, [expenseId]);
    const expense = expenseResult.rows[0];

    if (!expense) return null;

    // Consulta para obtener todos los pagos asociados
    const paymentsQuery = 'SELECT id, amount, description, date FROM payments WHERE expense_id = $1 ORDER BY date DESC';
    const paymentsResult = await pool.query(paymentsQuery, [expenseId]);

    // Combinar y devolver el objeto con el formato esperado por el frontend
    return {
        ...expense,
        totalAmount: parseFloat(expense.totalAmount), // Convertir a número flotante
        payments: paymentsResult.rows.map(p => ({
            ...p,
            amount: parseFloat(p.amount), // Convertir a número flotante
            // La fecha ya viene como objeto Date que se serializará correctamente
        })),
    };
};


// --- ENDPOINTS API ---

// 1. OBTENER GASTOS DEL USUARIO (GET /api/expenses?userId=...)
app.get(API_PREFIX, async (req, res) => {
    const { userId } = req.query;
    if (!userId) {
        return res.status(400).json({ error: 'Se requiere userId en la consulta.' });
    }

    try {
        const result = await pool.query('SELECT id FROM expenses WHERE owner_id = $1 ORDER BY created_at DESC', [userId]);
        const expensesPromises = result.rows.map(row => getExpenseById(row.id));
        const expenses = await Promise.all(expensesPromises);

        res.json(expenses.filter(e => e !== null));
    } catch (err) {
        console.error('Error al obtener gastos:', err.stack);
        res.status(500).json({ error: 'Error interno del servidor al obtener gastos.' });
    }
});


// 2. CREAR NUEVO GASTO (POST /api/expenses)
app.post(API_PREFIX, async (req, res) => {
    const { ownerId, description, totalAmount } = req.body;
    
    // Generar clave de compartir única de 8 caracteres
    const shareKey = crypto.randomBytes(4).toString('hex').toUpperCase();
    console.log(`[POST] Nuevo gasto creado con Clave: ${shareKey}`); // LOG DE DEBUG

    try {
        const result = await pool.query(
            'INSERT INTO expenses (owner_id, description, total_amount, share_key) VALUES ($1, $2, $3, $4) RETURNING id, share_key',
            [ownerId, description, totalAmount, shareKey]
        );
        res.status(201).json({ id: result.rows[0].id, shareKey: result.rows[0].share_key });
    } catch (err) {
        console.error('Error al crear gasto:', err.stack);
        res.status(500).json({ error: 'Error interno del servidor al crear gasto.' });
    }
});


// 3. REGISTRAR NUEVO PAGO (PUT /api/expenses/:id/payment)
app.put(`${API_PREFIX}/:id/payment`, async (req, res) => {
    const expenseId = req.params.id;
    const { amount, description } = req.body;

    if (!amount || isNaN(Number(amount))) {
        return res.status(400).json({ error: 'El monto del pago es inválido.' });
    }

    try {
        // 1. Insertar el nuevo pago
        await pool.query(
            'INSERT INTO payments (expense_id, amount, description) VALUES ($1, $2, $3)',
            [expenseId, amount, description]
        );
        
        // 2. Obtener y devolver el gasto actualizado
        const updatedExpense = await getExpenseById(expenseId);

        if (!updatedExpense) {
            return res.status(404).json({ error: 'Gasto no encontrado después de registrar el pago.' });
        }
        
        console.log(`[PUT] Pago registrado para Gasto ID: ${expenseId}`); // LOG DE DEBUG
        res.json(updatedExpense);
    } catch (err) {
        console.error('Error al registrar pago:', err.stack);
        res.status(500).json({ error: 'Error interno del servidor al registrar pago.' });
    }
});

// 4. VER GASTO COMPARTIDO POR CLAVE (GET /api/expenses/shared/:key) - CON LOGS
app.get(`${API_PREFIX}/shared/:key`, async (req, res) => {
    const shareKey = req.params.key;
    console.log(`[GET /shared] Intentando buscar clave: ${shareKey}`); // LOG 1: Qué clave se busca

    try {
        // 1. Buscar el ID del gasto por la clave compartida
        const expenseQuery = 'SELECT id FROM expenses WHERE share_key = $1';
        const expenseResult = await pool.query(expenseQuery, [shareKey]);
        const expenseRow = expenseResult.rows[0];

        if (!expenseRow) {
            console.log(`[GET /shared] Clave ${shareKey} NO ENCONTRADA en la tabla expenses.`); // LOG 2: Falla la búsqueda
            return res.status(404).json(null);
        }
        
        console.log(`[GET /shared] Gasto encontrado con ID: ${expenseRow.id}`); // LOG 3: Gasto encontrado

        // 2. Obtener y devolver el gasto completo
        const expense = await getExpenseById(expenseRow.id);

        res.json(expense);
    } catch (err) {
        console.error('Error al buscar gasto compartido:', err.stack); // LOG 4: Error de SQL
        res.status(500).json({ error: 'Error interno del servidor.' });
    }
});


// Iniciar el servidor
app.listen(PORT, async () => {
  console.log(`Servidor Express corriendo en http://localhost:${PORT}`);
  await initializeDatabase();
});