import unittest

import app as service


class AnalyticsApiValidationTests(unittest.TestCase):
    def setUp(self):
        service._PYTHON_API_KEY = None
        self.client = service.app.test_client()

    def test_internal_api_key_is_required_when_configured(self):
        service._PYTHON_API_KEY = 'test-secret'
        response = self.client.post('/analytics/regression', json={'data': []})
        self.assertEqual(response.status_code, 401)
        authorized = self.client.post('/analytics/regression', json={'data': []}, headers={'X-API-Key': 'test-secret'})
        self.assertEqual(authorized.status_code, 400)

    def test_post_requires_json_content_type(self):
        response = self.client.post('/analytics/regression', data='{}', content_type='text/plain')
        self.assertEqual(response.status_code, 415)

    def test_post_rejects_non_object_json(self):
        response = self.client.post('/analytics/regression', json=[])
        self.assertEqual(response.status_code, 400)

    def test_regression_rejects_unknown_feature(self):
        rows = [{'x': i, 'y': i * 2} for i in range(20)]
        response = self.client.post('/analytics/regression', json={
            'data': rows, 'target': 'y', 'features': ['missing_column']
        })
        self.assertEqual(response.status_code, 400)
        self.assertIn('Feature columns not found', response.get_json()['error'])

    def test_clustering_rejects_invalid_cluster_count(self):
        rows = [{'x': i, 'y': i * 2} for i in range(20)]
        response = self.client.post('/analytics/clustering', json={
            'data': rows, 'features': ['x', 'y'], 'n_clusters': 100
        })
        self.assertEqual(response.status_code, 400)

    def test_monte_carlo_rejects_invalid_iteration_count(self):
        response = self.client.post('/monte-carlo', json={
            'variables': [{'name': 'revenue', 'baseValue': 100}], 'iterations': -5
        })
        self.assertEqual(response.status_code, 400)

    def test_forecast_rejects_unbounded_periods(self):
        rows = [{'value': i} for i in range(10)]
        response = self.client.post('/analytics/forecast', json={
            'data': rows, 'value_column': 'value', 'periods': 100000
        })
        self.assertEqual(response.status_code, 400)


if __name__ == '__main__':
    unittest.main()
