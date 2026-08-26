import { defineStore } from 'pinia'
import api from '@/api/client.js'

export const useBalanceStore = defineStore('balance', {
  state: () => ({
    total_sats: 0,
    allocated_sats: 0,
    reserved_sats: 0,
    spendable_sats: 0,
    mints: [],
    loading: false,
    error: null,
  }),

  getters: {
    /**
     * Total sats formatted with comma separators (e.g. "1,234,567").
     */
    formattedTotal(state) {
      return state.total_sats.toLocaleString('en-US')
    },

    /**
     * Sats claimed by dedicated connections, comma separated.
     */
    formattedAllocated(state) {
      return state.allocated_sats.toLocaleString('en-US')
    },

    /**
     * Sats committed to payments in flight, comma separated.
     */
    formattedReserved(state) {
      return state.reserved_sats.toLocaleString('en-US')
    },

    /**
     * Sats the operator can actually send, comma separated.
     */
    formattedSpendable(state) {
      return state.spendable_sats.toLocaleString('en-US')
    },
  },

  actions: {
    async fetch() {
      this.loading = true
      this.error = null
      try {
        const data = await api.get('/api/v1/balance')
        this.total_sats = data.total_sats
        this.mints = data.mints
        // A server from before the ledger sends none of the allocation fields.
        // Falling back to the whole pool being spendable degrades to the old
        // behaviour instead of pinning every send button at zero.
        this.allocated_sats = data.allocated_sats ?? 0
        this.reserved_sats = data.reserved_sats ?? 0
        this.spendable_sats = data.spendable_sats ?? data.total_sats
      } catch (err) {
        this.error = err.message
      } finally {
        this.loading = false
      }
    },
  },
})
